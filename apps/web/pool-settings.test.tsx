import { poolSettingsSections } from "./dashboard-navigation.ts";
import {
  expectSettingsTemplate,
  renderLoadedSettings,
} from "./tests/settings-template.ts";
import { InfoTip } from "./ui/info-tip.tsx";
import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { createOperationRoutes } from "../manager/server/operations.ts";
import { createPolicyRoutes } from "../manager/server/policies.ts";
import { createPool } from "../../packages/control/store/operations.ts";
import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import { defaultPodResourceCeiling } from "../../packages/control/store/runner-resources.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import {
  bunnyKeyRotationRunbookUrl,
  BunnyPermissionsHealth,
  DomainSettings,
  bunnyHostnamesUrl,
  createFleetCapacity,
  FleetCeilingMeter,
  fleetCeilingUtilization,
  type BunnyPermissionsReportView,
} from "./fleet-capacity.tsx";
import { safeAlertLink } from "./activity-model.ts";
import {
  createFleetMaintenance,
  MaintenanceImpactPanel,
  MaintenanceSummaryStrip,
  sendFleetMaintenance,
} from "./fleet-maintenance.tsx";
import { runnerSetDigest } from "../manager/fleet/maintenance-preview.ts";
import type { ContainerRow, FleetResponse, Pool } from "./fleet-model.ts";
import { PoolsPanel, powerChangeMessage } from "./fleet-view.tsx";
import {
  NumberField,
  Override,
  PoolBurstinessCard,
  PoolSettings,
  capacityChanges,
  refusal,
  SaveStatus,
  Scaling,
  ScalingLimits,
  Schedule,
  submitScalingPolicy,
} from "./pool-settings.tsx";
import {
  RunnerConfiguration,
  type Configuration,
} from "./pool-configuration.tsx";
import { queueChangeMode } from "./pool-routing.tsx";
import { resetQueries } from "./queries.ts";
import {
  policyFromFields,
  scalingFields,
  scalingProfileDraft,
  type SettingsView,
} from "./settings-model.ts";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const admin = { githubUserId: 1234, login: "admin", role: "admin" } as const;
const grants = new GitHubGrants("1234:admin:*");
const put = (path: string, body: unknown) =>
  new Request(`https://example.invalid${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

async function poolRoutes(adminCeiling: number) {
  const directory = mkdtempSync(join(tmpdir(), "pool-settings-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(directory, "store.sqlite"),
    undefined,
    { synchronous: "OFF" },
  );
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-settings-test", 60_000)!);
  await createPool(store, {
    poolId: "pool-a",
    orgSlug: "org",
    clusterId: "cluster",
    queueId: "queue",
    queueKey: "ci-linux",
    region: "DE",
    registryId: "1",
    namePattern: "ci-%02d",
    encryptedAgentToken: new Uint8Array([1]),
    desiredVersion: "0.2.0",
    image: {
      namespace: "jatmn",
      name: "runner",
      digest: `sha256:${"b".repeat(64)}`,
    },
    adminCeiling,
    actorId: "1234",
    now: Date.now(),
    namePrefix: "ci-",
  });
  const policies = createPolicyRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
  });
  // The power route reads only the principal, grants and store.
  const operations = createOperationRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
    writesEnabled: false,
    operationAuthorized: async () => true,
    verified: new Set(),
    organization: "org",
    secrets: undefined as never,
    listApps: async () => [],
    preflightAgentToken: undefined as never,
    queueKey: undefined as never,
  });
  const settings = async () =>
    (
      (await (
        await policies(
          new Request("https://example.invalid/v1/pools/pool-a/settings"),
        )
      ).json()) as {
        settings: SettingsView;
      }
    ).settings;
  return {
    settings,
    save: (setting: string, body: unknown) =>
      policies(put(`/v1/pools/pool-a/${setting}`, body)),
    power: (off: boolean) =>
      operations(
        put("/v1/pools/pool-a/power", {
          off,
          revision: store.listPools("*")[0]!.revision,
        }),
      ),
  };
}

/** Expand function components without rendering, to reach an element's handlers. */
function find(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node)) return node;
  if (node.type === InfoTip) return undefined;
  if (typeof node.type === "function")
    return find(
      (node.type as (props: unknown) => ReactNode)(node.props),
      match,
    );
  return find(node.props.children as ReactNode, match);
}

const fixedPolicy = (fixedCount: number) => ({
  mode: "fixed",
  fixedCount,
  shutdownQuietMinutes: 10,
  runnerRefreshMinutes: null,
});

function renderScaling(
  current: SettingsView,
  overrides: Partial<Omit<ComponentProps<typeof Scaling>, "current">> = {},
) {
  return renderToStaticMarkup(
    <Scaling
      current={current}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
      {...overrides}
    />,
  );
}

test("a refused scaling save names the field and limit next to Save policy", async () => {
  const pool = await poolRoutes(2);
  const settings = await pool.settings();
  const refused = await pool.save("scaling-policy", {
    revision: settings.policyRevision,
    policy: fixedPolicy(3),
  });
  expect(refused.status).toBe(400);
  const feedback = await refusal(refused, "scaling-policy");
  expect(feedback.text).toBe(
    "Number of runners: Enter a whole number between 1 and 2.",
  );

  const target = { current: null };
  const status = (section: "scaling-policy" | "operating-limit") => (
    <SaveStatus
      feedback={feedback}
      section={section}
      pending={false}
      target={target}
    />
  );
  const scaling = renderScaling(settings, { status: status("scaling-policy") });
  expect(scaling).toContain("<dt>Runners allowed now</dt><dd>2</dd>");
  expect(scaling).toContain("<dt>Maximum runners right now</dt><dd>2</dd>");
  expect(scaling).toContain("<dt>Maximum runners</dt><dd>2</dd>");
  expect(scaling).not.toContain("under Capacity");
  const footer = scaling.slice(scaling.indexOf("Save scaling"));
  expect(footer).toContain(`data-tone="error">${feedback.text}</div>`);
  expect(renderToStaticMarkup(status("operating-limit"))).not.toContain(
    feedback.text,
  );

  const limit = await pool.save("operating-limit", {
    revision: settings.policyRevision,
    operatingMaximum: 5,
  });
  expect((await refusal(limit, "operating-limit")).text).toBe(
    "Maximum runners right now: Enter a whole number between 0 and 2.",
  );
});

test("turning a pool on says whether its saved scaling settings will start runners", async () => {
  const pool = await poolRoutes(2);
  expect(await powerChangeMessage(await pool.power(true), false)).toBe(
    "Pool turned off. Follow shutdown progress here.",
  );
  expect(await powerChangeMessage(await pool.power(false), true)).toBe(
    "Pool turned on. No scaling settings are saved, so no runners will start.",
  );

  expect((await pool.power(true)).status).toBe(202);
  const { policyRevision } = await pool.settings();
  expect(
    (
      await pool.save("scaling-policy", {
        revision: policyRevision,
        policy: fixedPolicy(1),
      })
    ).status,
  ).toBe(200);
  expect(await powerChangeMessage(await pool.power(false), true)).toBe(
    "Pool turned on. Saved settings apply.",
  );
  expect(
    await powerChangeMessage(new Response(null, { status: 409 }), true),
  ).toBe(
    "This pool changed while you were editing it. Check its latest status before trying again.",
  );
});

async function scalingPools() {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool",
        revision: 0,
        name: "Pool",
        queue: "queue",
        region: "region",
        inFlight: 0,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
        control: {
          policyNotice: { at: 0, issues: ["missing-scaling-policy"] },
        },
      },
      {
        id: "capped",
        revision: 3,
        name: "Capped",
        queue: "queue",
        region: "region",
        inFlight: 2,
        desired: 2,
        capped: { requested: 3, maximum: 2 },
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
      },
    ],
  });
  const { pools } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  return pools as [Pool, Pool];
}

const power = {
  changes: new Map(),
  gates: undefined,
  allowed: () => false,
  change: () => {},
};

test("the pool card's scaling warnings open that pool's settings", async () => {
  const [missing, capped] = await scalingPools();
  const policyViewer = {
    role: "manager" as const,
    pools: "*" as const,
    csrfToken: "csrf",
    capabilities: { pool: ["view-status", "view-policy"], installation: [] },
  };
  const panel = (pool: Pool, session?: typeof policyViewer) => (
    <PoolsPanel
      pool={pool}
      status=""
      session={session}
      actions={{ deleting: new Set(), power }}
    />
  );
  expect(renderToStaticMarkup(panel(missing, policyViewer))).toContain(
    `href="#/pools/${missing.id}/settings/scaling"`,
  );
  expect(renderToStaticMarkup(panel(missing))).not.toContain(
    "/settings/scaling",
  );
  // A capped pool opens the Capacity tab that holds its runner limits.
  const cappedHtml = renderToStaticMarkup(panel(capped, policyViewer));
  expect(cappedHtml).toContain(`href="#/pools/${capped.id}/settings/capacity"`);
  expect(cappedHtml).not.toContain("View limit");
});

test("a pool page shows its policy notice and the matching policy alert once, with the alert's actions", async () => {
  const issues = ["missing-scaling-policy"] as const;
  const [pool] = await scalingPools();
  const alertAdmin = {
    role: "admin" as const,
    pools: "*" as const,
    csrfToken: "csrf",
    capabilities: {
      pool: ["view-status", "view-policy", "manage-alerts"],
      installation: [],
    },
  };
  const policyAlert = {
    key: "scaling-paused:pool",
    kind: "scaling-paused",
    severity: "warning" as const,
    status: "open" as const,
    poolId: "pool",
    poolName: "Pool",
    // The alert names the pool, so its text differs from the pool's own notice.
    message: describePolicyIssues(issues, "Pool"),
  };
  const html = renderToStaticMarkup(
    <PoolsPanel
      pool={pool}
      status=""
      session={alertAdmin}
      alerts={{ alerts: [policyAlert] }}
      actions={{ deleting: new Set(), power }}
    />,
  );
  expect(html.match(/data-slot="attention-item"/g)).toHaveLength(1);
  expect(html).toContain(describePolicyIssues(issues));
  expect(html).not.toContain(policyAlert.message);
  expect(html).toContain('href="#/pools/pool/settings/scaling"');
  const notice = describePolicyIssues(issues);
  expect(html).toContain(`aria-label="Acknowledge alert: ${notice}"`);
  expect(html).toContain(`aria-label="Dismiss alert: ${notice}"`);
});

test("clearing a stop on a pool without a scaling policy keeps its result in place", async () => {
  const settings = await (await poolRoutes(2)).settings();
  const cleared = { ...settings, scaling: null, override: null };
  const saved = (
    <SaveStatus
      feedback={{ text: "Saved.", section: "override" }}
      section="override"
      pending={false}
      target={{ current: null }}
    />
  );
  const props = {
    current: cleared,
    onCountChange: () => {},
    save: async () => {},
    message: () => {},
    status: saved,
  };
  const shown = renderToStaticMarkup(<Override {...props} reporting />);
  expect(shown).toContain(">Saved.</div>");
  expect(shown).not.toContain("Clear stop override");
  expect(renderToStaticMarkup(<Override {...props} reporting={false} />)).toBe(
    "",
  );
});

test("scaling profiles replace mode-specific drafts, respect capacity and keep advanced edits", () => {
  const current = {
    effectiveOperatingMaximum: 3,
    scaling: fixedPolicy(5),
    schedule: {
      timeZone: "UTC",
      weekdays: [1],
      startMinute: 540,
      endMinute: 960,
      openingTarget: 4,
    },
  };
  const edits = {
    mode: "fixed",
    fixedCount: "2",
    shutdownQuietMinutes: "0",
    runnerRefreshMinutes: "45",
  };
  const advanced = { shutdownQuietMinutes: "0", runnerRefreshMinutes: "45" };
  const queue = { ...advanced, mode: "queue", busyTarget: "3" };
  expect(scalingProfileDraft("economy", current, edits, 15)).toEqual({
    ...queue,
    poolIdleMinutes: "2",
  });
  expect(scalingProfileDraft("balanced", current, edits, undefined)).toBe(
    edits,
  );
  expect(scalingProfileDraft("balanced", current, edits, null)).toEqual({
    ...queue,
    poolIdleMinutes: "10",
  });
  expect(scalingProfileDraft("balanced", current, edits, 15)).toEqual({
    ...queue,
    poolIdleMinutes: "15",
  });
  const warm = scalingProfileDraft("performance", current, edits, null);
  expect(warm).toEqual({
    ...advanced,
    mode: "activity",
    busyTarget: "3",
    idleMin: "1",
    poolIdleMinutes: "20",
  });
  expect(scalingProfileDraft("scheduled", current, warm, null)).toEqual({
    ...advanced,
    mode: "fixed",
    fixedCount: "3",
  });
  expect(
    scalingProfileDraft(
      "scheduled",
      { ...current, schedule: null },
      warm,
      null,
    ),
  ).toBe(warm);
  expect(
    scalingProfileDraft(
      "economy",
      { ...current, effectiveOperatingMaximum: 0 },
      edits,
      null,
    ),
  ).toBe(edits);
  const scheduled = scalingProfileDraft(
    "scheduled",
    { ...current, effectiveOperatingMaximum: 8 },
    {},
    null,
  );
  expect(
    policyFromFields({ ...scalingFields(current.scaling), ...scheduled }),
  ).toEqual({ value: fixedPolicy(4) });
});

test("profile preview distinguishes the fixed draft from scheduled capacity and waits for activity", async () => {
  const current = {
    ...(await (await poolRoutes(5)).settings()),
    scaling: fixedPolicy(1),
    schedule: {
      timeZone: "UTC",
      weekdays: [1],
      startMinute: 540,
      endMinute: 960,
      openingTarget: 4,
    },
  };
  const form = renderScaling(current, { draft: { fixedCount: "2" } });
  expect(form).toContain("Runners without schedule · 2");
  expect(form).toContain("During working hours · 4 runners");
  // The disabled preset keeps a hover tip that says why it waits.
  expect(form).toMatch(
    /<span data-slot="tooltip-hint" data-hint="[^"]*Available once the last 24 hours of activity load\."[^>]*><button[^>]*disabled=""[^>]*>Scale to zero · tuned to your jobs<\/button>/,
  );
  expect(form).not.toContain("Scale to zero · tuned to your jobs · 10 min");
});

test("Queue settings save without a hidden warm minimum and round trip through the manager", async () => {
  const pool = await poolRoutes(3);
  const policy = policyFromFields({
    mode: "queue",
    idleMin: "",
    fixedCount: "",
    busyTarget: "3",
    poolIdleMinutes: "5",
    shutdownQuietMinutes: "0",
    runnerRefreshMinutes: "",
  });
  if ("error" in policy) throw new Error(policy.error);
  expect(
    (
      await pool.save("scaling-policy", {
        revision: (await pool.settings()).policyRevision,
        policy: policy.value,
      })
    ).status,
  ).toBe(200);
  const current = await pool.settings();
  expect(current.scaling).toEqual({
    mode: "queue",
    busyTarget: 3,
    poolIdleMinutes: 5,
    shutdownQuietMinutes: 0,
    runnerRefreshMinutes: null,
  });
  const form = renderScaling(current);
  expect(form).toContain("Needs a dedicated Buildkite queue");
  expect(form).not.toMatch(/name="(fixedCount|idleMin)"/);
});

test("renders Last 24 hours card, gating savings extrapolation until >= 12h recorded", async () => {
  const current = {
    ...(await (await poolRoutes(4)).settings()),
    scaling: fixedPolicy(2),
  };
  const width = 300_000;
  // 24 buckets (2h < 12h) with 4 bursts separated by 10m gaps -> unlocks tuned preset, shows not enough history (no extrapolation).
  const values = [
    1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ];
  const report: AnalyticsResponse = {
    from: 0,
    to: values.length * width,
    width,
    current: [
      {
        id: "fleet",
        label: "Fleet",
        points: values.map((value, i) => ({
          at: i * width,
          value,
          samples: 1,
        })),
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
  const html = renderScaling(current, { activityReport: report });
  expect(html).toContain("Last 24 hours");
  expect(html).not.toMatch(/<p[ >]/);
  expect(html.match(/data-slot="stat-card"/g)).toHaveLength(4);
  expect(html).toContain("Not enough history yet (needs 12 hours)");
  expect(html).not.toContain("Good fit for scale to zero");
  expect(html).not.toContain("Estimated for 24 hours");
  expect(html).toContain("17%");
  expect(html).toContain("4 of 24 periods busy");
  expect(html).toContain("1 h 10 min");
  expect(html).toContain("2 h so far");
  expect(html).toContain("Scale to zero · tuned to your jobs · 15 min");

  // Even when an idle rate is entered, < 12h observed must never show a dollar extrapolation.
  const shortWithRate = renderToStaticMarkup(
    <PoolBurstinessCard
      summary={{
        measuredBuckets: 24,
        activeBuckets: 4,
        activePercent: 17,
        longestIdleGapMinutes: 70,
        burstCount: 4,
        peakBusy: 1,
        observedHours: 2,
        estimatedIdleHoursSavedPerDay: null,
        baselineRunners: 2,
      }}
      idleRate="0.05"
    />,
  );
  expect(shortWithRate).toContain("Not enough history yet (needs 12 hours)");
  expect(shortWithRate).not.toContain("Good fit for scale to zero");
  expect(shortWithRate).not.toContain("/day");
  expect(shortWithRate).not.toContain("/mo");

  // >= 12h observed unlocks the full estimate, Good fit badge, and dollar extrapolation.
  const withRate = renderToStaticMarkup(
    <PoolBurstinessCard
      summary={{
        measuredBuckets: 288,
        activeBuckets: 24,
        activePercent: 8,
        longestIdleGapMinutes: 600,
        burstCount: 4,
        peakBusy: 2,
        observedHours: 24,
        estimatedIdleHoursSavedPerDay: 22,
        baselineRunners: 1,
      }}
      idleRate="0.05"
    />,
  );
  expect(withRate).toContain("Good fit for scale to zero");
  expect(withRate).toContain("Scale to zero vs always on (1 runner)");
  expect(withRate).toContain("10 h");
  expect(withRate).toContain("22 h");
  expect(withRate).toContain("$1.10/day");
});

test("places the collapsed presets and Last 24 hours section above Mode, Runners, inline limits and Save", async () => {
  const current = {
    ...(await (await poolRoutes(5)).settings()),
    operatingMaximum: 4,
    effectiveOperatingMaximum: 4,
    scaling: fixedPolicy(2),
    effectiveScaling: fixedPolicy(2),
  };
  const width = 300_000;
  const report: AnalyticsResponse = {
    from: 0,
    to: 12 * width,
    width,
    current: [
      {
        id: "fleet",
        label: "Fleet",
        points: [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0].map((value, i) => ({
          at: i * width,
          value,
          samples: 1,
        })),
      },
    ],
    previous: null,
    events: [],
    moreEvents: false,
    rateCardMissing: false,
  };
  const openCapacity = mock(() => {});
  const html = renderScaling(current, {
    activityReport: report,
    onOpenCapacity: openCapacity,
  });

  const modeIdx = html.indexOf('name="mode"');
  const runnersIdx = html.indexOf('name="fixedCount"');
  const limitsIdx = html.indexOf('aria-label="Runner limits"');
  const saveIdx = html.indexOf("Save scaling");
  const presetsTag =
    html.match(/<div\b[^>]*aria-label="Quick scaling presets"[^>]*>/)?.[0] ??
    "";
  const presetsIdx = presetsTag ? html.indexOf(presetsTag) : -1;
  const burstinessIdx = html.indexOf("Last 24 hours");

  const resetIdx = html.indexOf("Reset to saved");
  expect(presetsIdx).toBeGreaterThan(-1);
  expect(burstinessIdx).toBeGreaterThan(presetsIdx);
  expect(resetIdx).toBeGreaterThan(presetsIdx);
  expect(modeIdx).toBeGreaterThan(burstinessIdx);
  expect(modeIdx).toBeGreaterThan(resetIdx);
  expect(runnersIdx).toBeGreaterThan(modeIdx);
  expect(limitsIdx).toBeGreaterThan(runnersIdx);
  expect(saveIdx).toBeGreaterThan(limitsIdx);
  // Presets & Last 24 hours starts collapsed so core controls stay visible without scrolling.
  expect(presetsTag).toContain('data-slot="disclosure"');
  expect(presetsTag).toContain('data-state="closed"');
  // The help tip belongs to the presets heading, not to the preset row.
  const presets = html.slice(presetsIdx, modeIdx);
  expect(presets).toMatch(
    /data-slot="disclosure-trigger"[\s\S]*?<\/button><button[^>]*aria-label="Choose a preset to fill the form below/,
  );
  expect(presets.match(/aria-label="Choose a preset/g)).toHaveLength(1);
  // Unselected presets show no check mark; each has a hover tip.
  for (const label of [
    "Scale to zero · 2 min idle",
    "Keep 1 runner ready",
    "Working hours",
  ])
    expect(presets).toMatch(
      new RegExp(
        `data-slot="tooltip-hint"[^>]*><button[^>]*>${label}</button>`,
      ),
    );
  expect(presets).not.toContain("M20 6 9 17l-5-5");
  expect(html).toContain("Max 4");
  expect(html).toContain("<dt>Runners allowed now</dt><dd>4</dd>");
  expect(html).toContain("<dt>Maximum runners right now</dt><dd>4</dd>");
  expect(html).toContain("<dt>Maximum runners</dt><dd>5</dd>");
  expect(html).toContain("Edit limits");

  const editLimits = find(
    <ScalingLimits current={current} onOpenCapacity={openCapacity} />,
    ({ type, props }) =>
      type === ActionButton && props.children === "Edit limits",
  );
  expect(editLimits).toBeDefined();
  (editLimits!.props.onClick as () => void)();
  expect(openCapacity).toHaveBeenCalledTimes(1);
});

test("GitHub-only scaling offers queue presets alongside Fixed and Activity", async () => {
  const current = await (await poolRoutes(3)).settings();
  const html = renderScaling({ ...current, routingBackend: "github" });
  expect(html).toContain('value="fixed"');
  expect(html).toContain('value="activity"');
  expect(html).toContain('value="queue"');
  expect(html).not.toContain("Needs a dedicated Buildkite queue");
  expect(html).toContain("Scale to zero");
  expect(html).toContain("Keep 1 runner ready");
});

test("unconfigured pool opens as No settings saved and requires an explicit mode choice to save", async () => {
  const pool = await poolRoutes(3);
  const settings = await pool.settings();
  expect(settings.scaling).toBeNull();

  const save = mock(async () => {});
  const message = mock(() => {});
  const renderUnconfigured = (enabled: boolean, current = settings) =>
    renderScaling(current, { enabled, save, message });
  const readOnly = renderUnconfigured(false);
  expect(readOnly).toContain(
    "Ask a pool administrator to save scaling settings before runners start.",
  );
  expect(readOnly).not.toContain("Choose a scaling mode");
  expect(readOnly).not.toContain("Save scaling");
  expect(readOnly).toMatch(/<select[^>]+name="mode"[^>]+disabled=""/);
  const unconfiguredHtml = renderUnconfigured(true);
  expect(unconfiguredHtml).toContain(
    "Choose a scaling mode to set up runners.",
  );
  expect(unconfiguredHtml).toContain(
    '<option value="" selected="">No settings saved</option>',
  );
  expect(unconfiguredHtml).not.toContain('name="fixedCount"');
  expect(unconfiguredHtml).toMatch(
    /<button[^>]*type="submit"[^>]*disabled=""[^>]*>(?:<svg[\s\S]*?<\/svg>)?<span>Save scaling<\/span><\/button>/,
  );

  // Even a direct form submit cannot silently create a policy without a chosen mode.
  submitScalingPolicy(
    scalingFields(settings.scaling),
    [],
    settings,
    true,
    save,
    message,
  );
  expect(save).not.toHaveBeenCalled();
  expect(message).toHaveBeenCalledWith(
    "Mode: Choose a scaling mode before saving.",
    "error",
    "mode",
  );

  // An invalid saved policy also opens as No settings saved with Save disabled until a mode is chosen.
  const invalidSettings = { ...settings, scalingInvalid: true };
  const invalidReadOnly = renderUnconfigured(false, invalidSettings);
  expect(invalidReadOnly).toContain(
    "Ask a pool administrator to replace invalid scaling settings.",
  );
  expect(invalidReadOnly).not.toContain("Choose a mode");
  expect(invalidReadOnly).not.toContain("Save scaling");
  const invalidHtml = renderUnconfigured(true, invalidSettings);
  expect(invalidHtml).toContain(
    '<option value="" selected="">No settings saved</option>',
  );
  expect(invalidHtml).toContain(
    "Saved scaling settings aren&#x27;t valid. Choose a mode to replace them.",
  );
  expect(invalidHtml).toMatch(
    /<button[^>]*type="submit"[^>]*disabled=""[^>]*>(?:<svg[\s\S]*?<\/svg>)?<span>Save scaling<\/span><\/button>/,
  );

  // Once the operator explicitly chooses a mode, Runners appears, Save enables, and submitting saves.
  let savedPromise: Promise<void> | null = null;
  const chosenSave = mock(
    async (
      _name: string,
      payload: Record<string, unknown>,
      revision: Record<string, unknown>,
    ) => {
      const response = await pool.save("scaling-policy", {
        ...payload,
        ...revision,
      });
      expect(response.status).toBe(200);
    },
  );
  const chosenHtml = renderScaling(settings, {
    draft: { mode: "fixed" },
    save: chosenSave,
  });
  expect(chosenHtml).toContain('name="fixedCount"');
  expect(chosenHtml).not.toMatch(
    /<button[^>]*type="submit"[^>]*disabled=""[^>]*>(?:<svg[\s\S]*?<\/svg>)?<span>Save scaling<\/span><\/button>/,
  );

  submitScalingPolicy(
    { ...scalingFields(settings.scaling), mode: "fixed" },
    [],
    settings,
    true,
    (name, payload, revision) => {
      savedPromise = chosenSave(name, payload, revision);
      return savedPromise;
    },
    () => {},
  );
  await savedPromise!;
  expect(chosenSave).toHaveBeenCalledTimes(1);
  expect((await pool.settings()).scaling).toEqual(fixedPolicy(1));
});

test("limited saved scaling values name the specific field, saved value, and binding limit", async () => {
  const pool = await poolRoutes(5);
  const initial = await pool.settings();
  expect(
    (
      await pool.save("scaling-policy", {
        revision: initial.policyRevision,
        policy: fixedPolicy(5),
      })
    ).status,
  ).toBe(200);

  // Lowering operating maximum below saved fixedCount limits by the operating maximum.
  const afterPolicy = await pool.settings();
  expect(
    (
      await pool.save("operating-limit", {
        revision: afterPolicy.policyRevision,
        operatingMaximum: 3,
      })
    ).status,
  ).toBe(200);
  const clampedByOpMax = await pool.settings();
  const opMaxHtml = renderScaling(clampedByOpMax);
  expect(opMaxHtml).toContain(
    "Number of runners is saved as 5, limited to 3 by Maximum runners right now.",
  );
  expect(opMaxHtml).not.toContain("Some saved values are above today's limits");

  // Lowering admin ceiling also lowers the stored operating maximum, limiting by both limits.
  expect(
    (
      await pool.save("ceiling", {
        revision: clampedByOpMax.policyRevision,
        adminCeiling: 2,
      })
    ).status,
  ).toBe(200);
  const clampedByCeiling = await pool.settings();
  const ceilingHtml = renderScaling(clampedByCeiling);
  expect(ceilingHtml).toContain(
    "Number of runners is saved as 5, limited to 2 by both Maximum runners and Maximum runners right now.",
  );

  // When operatingMaximum is unset (null) and adminCeiling limits, names the maximum runners limit specifically.
  const ceilingOnlyHtml = renderScaling({
    ...clampedByCeiling,
    operatingMaximum: null,
  });
  expect(ceilingOnlyHtml).toContain(
    "Number of runners is saved as 5, limited to 2 by Maximum runners.",
  );
});

test("runner limits keep the help and error descriptions apart from the label", () => {
  const html = renderToStaticMarkup(
    <>
      <NumberField
        id="maximum"
        label="Maximum runners"
        hint="Set an upper limit."
        aria-describedby="maximum-error"
      />
      <span id="maximum-error">Required</span>
    </>,
  );
  expect(html).toContain('for="maximum">Maximum runners</label>');
  expect(html).toContain('id="maximum-help">Set an upper limit.</span>');
  expect(html).toContain('aria-describedby="maximum-error maximum-help"');
});

test("all pool settings tabs use the shared settings template", async () => {
  const pool = await poolRoutes(4);
  const current = {
    ...(await pool.settings()),
    scaling: fixedPolicy(1),
    routingBackend: "github",
  };
  const session = {
    ...admin,
    pools: "*" as const,
    csrfToken: "test",
    capabilities: {
      pool: ["edit-scaling-policy", "edit-schedule", "set-capacity-ceiling"],
      installation: [],
    },
  };
  const route = {
    poolId: current.poolId,
    position: 1,
    labelSets: [["linux"]],
    repositories: [],
  };
  const directory = { routes: [route], repositories: [] };
  for (const { id } of poolSettingsSections) {
    const html = renderLoadedSettings(
      <PoolSettings
        poolId={current.poolId}
        session={session}
        page={id}
        powerPending={false}
        onSaved={() => {}}
        canContinue={() => true}
      />,
      current,
      id === "routing" ? directory : undefined,
      id === "capacity"
        ? {
            podCeiling: defaultPodResourceCeiling,
            runnerResources: {
              limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
              overrides: [],
            },
          }
        : undefined,
    );
    if (id === "capacity") expect(html).toContain("4 apps");
    expectSettingsTemplate(html, id, 1);
  }
});

test("Routing never renders an unreachable tab list while checking access", () => {
  const html = renderToStaticMarkup(
    <PoolSettings
      poolId="pool-a"
      session={{
        csrfToken: "test",
        capabilities: { pool: ["view-policy"], installation: [] },
      }}
      page="routing"
      powerPending={false}
      onSaved={() => {}}
      canContinue={() => true}
    />,
  );
  expect(html).toContain("Loading settings");
  expect(html).not.toContain('role="tablist"');
  expect(html).not.toContain('aria-labelledby="pool-settings-tab-routing"');
});

test("Schedule restores the draft, including empty fields with validation errors", async () => {
  const current = await (await poolRoutes(4)).settings();
  const html = renderToStaticMarkup(
    <Schedule
      current={current}
      draft={{
        timeZone: "",
        weekdays: [3, 7],
        start: "09:02",
        end: "17:23",
        openingTarget: "4",
      }}
      enabled
      invalid="timeZone"
      message={() => {}}
      save={async () => {}}
      status="Choose a time zone."
      recheck={() => {}}
    />,
  );
  expect(html).toMatch(/<input[^>]*aria-invalid="true"[^>]*value=""/);
  expect(html.match(/aria-checked="true"/g)).toHaveLength(2);
  expect(html).toContain('value="09:02"');
  expect(html).toContain('value="17:23"');
  expect(html).toContain('name="openingTarget" value="4"');
  const override = renderToStaticMarkup(
    <Override
      current={{ ...current, scaling: fixedPolicy(2) }}
      count="0"
      onCountChange={() => {}}
      invalid="count"
      save={async () => {}}
      message={() => {}}
      reporting
      status="Enter a whole number of runners, or leave it blank."
    />,
  );
  expect(override).toMatch(
    /<input[^>]*aria-invalid="true"[^>]*name="count" value="0"/,
  );
});

test("capacity saves authorized changes in order using each returned policy revision", async () => {
  const pool = await poolRoutes(4);
  let current = await pool.settings();
  const data = new FormData();
  data.set("operatingMaximum", "7");
  expect(capacityChanges(current, data)).toContain("exceeds");
  data.set("adminCeiling", "8");
  const changes = capacityChanges(current, data);
  if (typeof changes === "string") throw new Error(changes);
  expect(changes.map((change) => change.setting)).toEqual([
    "ceiling",
    "operating-limit",
  ]);
  const apply = async (change: (typeof changes)[number]) => {
    const response = await pool.save(change.setting, {
      revision: current.policyRevision,
      ...change.payload,
    });
    expect(response.status).toBe(200);
    current = ((await response.json()) as { settings: SettingsView }).settings;
  };
  const [first, second] = changes;
  if (!first || !second) throw new Error("Expected two limits");
  await apply(first);
  await apply(second);
  expect(current.effectiveOperatingMaximum).toBe(7);
  expect(capacityChanges(current, data)).toEqual([]);
  data.delete("adminCeiling");
  data.set("operatingMaximum", "0");
  expect(capacityChanges(current, data)).toEqual([
    { setting: "operating-limit", payload: { operatingMaximum: 0 } },
  ]);
  data.set("adminCeiling", "2");
  expect(capacityChanges(current, data)).toEqual([
    { setting: "operating-limit", payload: { operatingMaximum: 0 } },
    { setting: "ceiling", payload: { adminCeiling: 2 } },
  ]);
});

test("createFleetCapacity clears stale fleetSnapshot when /v1/fleet fails or omits totals on reload", async () => {
  const originalFetch = globalThis.fetch;
  cleanup.push(() => {
    globalThis.fetch = originalFetch;
    resetQueries();
  });

  let fleetCall = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url === "/v1/policies/fleet") {
      return Response.json({
        revision: 1,
        applicationQuota: 20,
        fleetCeiling: 10,
        actorId: null,
      });
    }
    if (url === "/v1/fleet") {
      fleetCall++;
      if (fleetCall === 1) {
        return Response.json({
          pools: [],
          totals: { inFlightRunners: 7, observedRunners: 7 },
        });
      }
      if (fleetCall === 2) {
        return new Response("unavailable", { status: 503 });
      }
      return Response.json({ pools: [] });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  let rendered: ReactNode = null;
  const container = {
    hidden: true,
    querySelector: () => null,
  } as unknown as HTMLElement;
  const view = createFleetCapacity(container, {
    createContainerRoot: () => ({
      render(node) {
        rendered = node;
      },
    }),
  });
  const session = {
    csrfToken: "tok",
    capabilities: { installation: ["set-application-quota"], pool: [] },
  };

  view.setPage("limits");
  await view.update(session);
  expect(renderToStaticMarkup(rendered)).toContain("7 starting or running");
  expect(renderToStaticMarkup(rendered)).toContain("Maximum 10");

  // Force a reload where /v1/fleet returns 503 while /v1/policies/fleet succeeds: stale utilization must clear.
  resetQueries();
  await view.update(session);
  const afterError = renderToStaticMarkup(rendered);
  expectSettingsTemplate(afterError, "limits", 1);
  expect(afterError).toContain("Save fleet capacity");
  expect(afterError).not.toContain("7 starting or running");
  expect(afterError).not.toContain("Fleet maximum runners utilization");

  // Reload returning without `totals` also keeps fleetSnapshot cleared.
  resetQueries();
  await view.update(session);
  expect(renderToStaticMarkup(rendered)).not.toContain(
    "Fleet maximum runners utilization",
  );

  view.hide();
});

test("fleet ceiling utilization warns at >=85% and maintenance impact preview quantifies blast radius", () => {
  expect(
    fleetCeilingUtilization({ inFlightRunners: 17, observedRunners: 17 }, 20),
  ).toMatchObject({
    activeRunners: 17,
    percent: 85,
    headroom: 3,
    nearCeiling: true,
    atCeiling: false,
  });
  expect(
    fleetCeilingUtilization({ inFlightRunners: 16, observedRunners: 16 }, 20),
  ).toMatchObject({
    activeRunners: 16,
    percent: 80,
    headroom: 4,
    nearCeiling: false,
    atCeiling: false,
  });

  const warnMeter = renderToStaticMarkup(
    <FleetCeilingMeter
      snapshot={{ inFlightRunners: 17, observedRunners: 16 }}
      fleetCeiling={20}
      applicationQuota={18}
    />,
  );
  expect(warnMeter).toContain("Close to the maximum (85% or more)");
  expect(warnMeter).toContain("17 starting or running");
  expect(warnMeter).toContain("Maximum 20");
  expect(warnMeter).toContain("85%");
  expect(warnMeter).toContain("3 more runners allowed");
  expect(warnMeter).toContain("above the Bunny app limit (18)");
  expect(warnMeter).toContain('data-slot="stat-card"');
  expect(warnMeter).toContain('data-slot="alert"');

  // fleetCeiling === 0 must never render green "Room available".
  expect(
    fleetCeilingUtilization({ inFlightRunners: 0, observedRunners: 0 }, 0),
  ).toMatchObject({
    fleetCeiling: 0,
    headroom: 0,
    nearCeiling: true,
    atCeiling: true,
  });
  const zeroMeter = renderToStaticMarkup(
    <FleetCeilingMeter
      snapshot={{ inFlightRunners: 0, observedRunners: 0 }}
      fleetCeiling={0}
      applicationQuota={10}
    />,
  );
  expect(zeroMeter).toContain("Maximum set to 0");
  expect(zeroMeter).not.toContain("Room available");

  const impactHtml = renderToStaticMarkup(
    <MaintenanceImpactPanel
      action="stop"
      impact={{
        poolsCount: 3,
        poolsWithRunners: 2,
        totalRunners: 5,
        busyRunners: 2,
        idleRunners: 2,
        drainingRunners: 1,
        pausedRunners: 0,
        otherRunners: 0,
        runningJobs: 2,
      }}
    />,
  );
  expect(impactHtml).toContain("Pools affected");
  expect(impactHtml).toContain("2 with active runners");
  expect(impactHtml).toContain("2 busy · 2 idle");
  expect(impactHtml).toContain("1 shutting down");
  expect(impactHtml).toContain("Jobs allowed to finish");
  expect(impactHtml).toContain("Running jobs finish before runners shut down");

  // Unchecked pools hide misleading zero runner/busy/idle counts.
  const unobservedPool = {
    id: "p1",
    status: "unknown",
    runners: null,
  } as unknown as Pool;
  const unobservedStrip = renderToStaticMarkup(
    <MaintenanceSummaryStrip pools={[unobservedPool]} rows={[]} />,
  );
  expect(unobservedStrip).toContain("1 pool");
  expect(unobservedStrip).toContain("Some pools couldn&#x27;t be checked");
  expect(unobservedStrip).not.toContain("0 runners");
  expect(unobservedStrip).not.toContain("0 busy");
  expect(unobservedStrip).not.toContain("0 idle");
});

/** The first React element in a tree that matches, searching props and children. */
function findElement(
  node: ReactNode,
  match: (element: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;
  if (match(node)) return node;
  return findElement(node.props.children as ReactNode, match);
}

test("Force stop all runners sits apart on the right and sends nothing until its confirmation", async () => {
  const originalFetch = globalThis.fetch;
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    requests.push({ url: String(input), init });
    return Response.json({ action: "force-stop", pools: 2 }, { status: 202 });
  }) as typeof fetch;
  cleanup.push(() => {
    globalThis.fetch = originalFetch;
  });
  const pools = [
    {
      id: "pool-a",
      name: "Example Linux",
      revision: 4,
      status: "observed",
      runners: [
        { id: "runner-a1", name: "example-01", state: "ready" },
        { id: "runner-a2", name: "example-02", state: "ready" },
      ],
    },
    {
      id: "pool-b",
      name: "Example Arm",
      revision: 2,
      status: "observed",
      runners: [],
    },
  ] as unknown as FleetResponse["pools"];
  const rows = [
    {
      key: "runner-a1:c1",
      worker: "pod-1",
      runner: { id: "runner-a1", state: "ready" },
      container: { name: "runner" },
      state: "Busy",
      agent: { job: { id: "job-1", label: "example-pipeline #42 · Build" } },
    },
    {
      key: "runner-a2:c1",
      worker: "pod-2",
      runner: { id: "runner-a2", state: "ready" },
      container: { name: "runner" },
      state: "Idle",
      agent: { job: null },
    },
  ] as unknown as ContainerRow[];
  const session = {
    role: "admin" as const,
    pools: "*" as const,
    csrfToken: "csrf",
    capabilities: { pool: [], installation: ["pause-fleet", "stop-fleet"] },
  };
  let section: ReactNode = null;
  let preview: ReactNode = null;
  const dialog = {
    open: false,
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    showModal() {
      dialog.open = true;
    },
    close() {
      dialog.open = false;
    },
  };
  const maintenance = createFleetMaintenance(
    { hidden: true } as HTMLElement,
    dialog as unknown as HTMLDialogElement,
    () => {},
    {
      createContainerRoot: () => ({
        render(node: ReactNode) {
          section = node;
        },
      }),
      dialog: {
        createDialogRoot: () => ({
          render(node: ReactNode) {
            preview = node;
          },
          unmount() {},
        }),
        sync: (fn) => fn(),
      },
    },
  );
  maintenance.update(session, pools, rows);
  expectSettingsTemplate(renderToStaticMarkup(section), "maintenance", 0);

  // The two actions that let jobs finish stay on the left; Force stop is the destructive one on the right.
  const row = findElement(
    section,
    ({ props }) =>
      typeof props.className === "string" &&
      props.className.includes("justify-between"),
  );
  if (!row) throw new Error("no action row");
  const [left, right] = row.props.children as [
    ReactElement<{ children: ReactElement<{ children: string }>[] }>,
    ReactElement<Record<string, unknown>>,
  ];
  expect(left.props.children.map(({ props }) => props.children)).toEqual([
    "Pause all runners",
    "Finish jobs and stop all runners",
  ]);
  expect(right.props).toMatchObject({
    variant: "destructive",
    children: "Force stop all runners",
  });

  // Clicking it only opens the confirmation.
  (right.props.onClick as () => void)();
  expect(dialog.open).toBe(true);
  expect(requests).toEqual([]);
  const confirmation = renderToStaticMarkup(preview);
  expect(confirmation).toContain("Force stop all runners");
  expect(confirmation).toContain("Running jobs are canceled.");
  expect(confirmation).toContain(
    "Running jobs are canceled and runners shut down right away",
  );
  expect(confirmation).toContain("Jobs canceled");
  for (const listed of [
    "Example Linux",
    "Example Arm",
    "example-01",
    "example-02",
    "example-pipeline #42 · Build",
  ])
    expect(confirmation).toContain(listed);
  expect(confirmation).toMatch(
    /<button[^>]*class="[^"]*button danger[^"]*"[^>]*>(?:(?!<\/button>).)*Force stop all runners<\/span><\/button>/,
  );
  expect(requests).toEqual([]);

  // Confirming sends the force stop for the previewed pools and runners.
  expect(
    await sendFleetMaintenance({ session, pools }, "force-stop", () => true),
  ).toEqual({
    saved: true,
    message:
      "All runners are shutting down now. Each pool stays stopped until you clear its stop in pool settings.",
  });
  expect(requests).toHaveLength(1);
  const [request] = requests;
  expect(request?.url).toBe("/v1/fleet/operations");
  expect(request?.init?.method).toBe("POST");
  expect(JSON.parse(String(request?.init?.body))).toEqual({
    action: "force-stop",
    pools: [
      {
        id: "pool-a",
        revision: 4,
        runnerDigest: await runnerSetDigest(["runner-a2", "runner-a1"]),
      },
      { id: "pool-b", revision: 2, runnerDigest: await runnerSetDigest([]) },
    ],
  });
  // A dialog closed before sending sends nothing.
  expect(
    await sendFleetMaintenance({ session, pools }, "force-stop", () => false),
  ).toBeNull();
  expect(requests).toHaveLength(1);

  // An installation Manager, without the Admin stop grant, has no Force stop.
  maintenance.update(
    {
      ...session,
      role: "manager" as never,
      capabilities: { pool: [], installation: ["pause-fleet"] },
    },
    pools,
    rows,
  );
  expect(renderToStaticMarkup(section)).not.toContain("Force stop all runners");
});

test("BunnyPermissionsHealth renders all checks, warning banner with runbook link when Statistics is missing, and avoids ceiling prose", () => {
  const missingStats: BunnyPermissionsReportView = {
    checkedAt: 1_800_000_000_000,
    probedAppId: "app-1",
    missingPermissions: ["Statistics"],
    checks: [
      { id: "listApps", label: "List apps", permission: "Read", status: "ok" },
      { id: "getApp", label: "Read app", permission: "Read", status: "ok" },
      {
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "missing-permission",
        failure: {
          kind: "forbidden",
          status: 403,
          providerCode: "scopedApiKey.forbidden",
        },
      },
      {
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "missing-permission",
        failure: {
          kind: "forbidden",
          status: 403,
          providerCode: "scopedApiKey.forbidden",
        },
      },
    ],
  };
  const missingHtml = renderToStaticMarkup(
    <BunnyPermissionsHealth report={missingStats} onRecheck={() => {}} />,
  );
  expect(missingHtml).toContain("Bunny API key permissions");
  expect(missingHtml).toContain("List apps (Read)");
  expect(missingHtml).toContain("Read app (Read)");
  expect(missingHtml).toContain("Metrics charts (Statistics)");
  expect(missingHtml).toContain("Cost summary (Statistics)");
  expect(missingHtml).toContain("Missing Statistics");
  expect(missingHtml).toContain(
    "Replace BUNNY_API_KEY with a key granting Statistics to restore CPU, memory and cost readings",
  );
  expect(missingHtml).toContain("Check details");
  expect(missingHtml).not.toContain("HTTP 403 · scopedApiKey.forbidden");
  expect(missingHtml).toContain(bunnyKeyRotationRunbookUrl);
  expect(missingHtml).toContain("Re-check permissions");
  expect(missingHtml.toLowerCase()).not.toContain("ceiling");

  const noChecks = renderToStaticMarkup(
    <BunnyPermissionsHealth
      report={{ ...missingStats, checks: [], missingPermissions: [] }}
    />,
  );
  expect(noChecks).toContain("No checks reported");
  expect(noChecks).toContain("Bunny returned no checks. Re-check permissions.");
  expect(noChecks).not.toContain("All checked permissions OK");
  const zoneOnly = renderToStaticMarkup(
    <BunnyPermissionsHealth
      report={{
        ...missingStats,
        checks: [],
        missingPermissions: ["DnsZone.Read", "PullZone.Read"],
      }}
    />,
  );
  expect(zoneOnly).toContain(">2 missing<");
  expect(zoneOnly).toContain("DnsZone.Read for the selected zone");
  expect(zoneOnly).toContain("PullZone.Read for the selected zone");
  expect(zoneOnly).toContain("BUNNY_DNS_API_KEY");
  expect(zoneOnly).toContain("BUNNY_PULLZONE_API_KEY");
  expect(zoneOnly).toContain(
    "docs/bunny-api-key.md#optional-custom-domain-keys",
  );
  expect(zoneOnly).not.toContain("Replace the Bunny API key");
  const mixed = renderToStaticMarkup(
    <BunnyPermissionsHealth
      report={{
        ...missingStats,
        missingPermissions: ["Statistics", "PullZone.Read"],
      }}
    />,
  );
  expect(mixed).toContain("BUNNY_API_KEY");
  expect(mixed).toContain("BUNNY_PULLZONE_API_KEY");
  expect(mixed).not.toContain("BUNNY_DNS_API_KEY");
  expect(mixed).toContain(bunnyKeyRotationRunbookUrl);
  expect(mixed).toContain("docs/bunny-api-key.md#optional-custom-domain-keys");

  const tooBroad = renderToStaticMarkup(
    <BunnyPermissionsHealth
      report={{
        ...missingStats,
        missingPermissions: [],
        checks: [
          {
            id: "listDnsZones",
            label: "Manager key · DNS zones",
            permission: "No access",
            status: "over-broad",
            keyName: "BUNNY_API_KEY",
          },
          {
            id: "listPullZones",
            label: "Manager key · pull zones",
            permission: "No access",
            status: "over-broad",
            keyName: "BUNNY_API_KEY",
          },
          {
            id: "dnsApps",
            label: "DNS key · apps",
            permission: "No access",
            status: "over-broad",
            keyName: "BUNNY_DNS_API_KEY",
          },
          {
            id: "pullApps",
            label: "Pull key · apps",
            permission: "No access",
            status: "over-broad",
            keyName: "BUNNY_PULLZONE_API_KEY",
          },
          {
            id: "getDnsZone",
            label: "DNS key · selected zone",
            permission: "DnsZone.Read",
            status: "ok",
          },
        ],
      }}
    />,
  );
  expect(tooBroad).toContain("Bunny key is broader than MagicKites needs");
  expect(tooBroad).toContain("/docs/bunny-api-key.md");
  expect(tooBroad).toContain(
    "BUNNY_API_KEY, BUNNY_DNS_API_KEY, BUNNY_PULLZONE_API_KEY",
  );
  expect(tooBroad.match(/BUNNY_API_KEY/g)).toHaveLength(1);
  expect(tooBroad).toContain("DNS key · selected zone");
  expect(tooBroad).not.toContain("All checked permissions OK");

  const zeroApp: BunnyPermissionsReportView = {
    checkedAt: 1_800_000_000_000,
    probedAppId: null,
    missingPermissions: [],
    checks: [
      { id: "listApps", label: "List apps", permission: "Read", status: "ok" },
      {
        id: "getApp",
        label: "Read app",
        permission: "Read",
        status: "skipped",
        detail: "No Bunny apps exist in the account yet to check.",
      },
      {
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "skipped",
        detail: "No Bunny apps exist in the account yet to check.",
      },
      {
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "skipped",
        detail: "No Bunny apps exist in the account yet to check.",
      },
    ],
  };
  const zeroHtml = renderToStaticMarkup(
    <BunnyPermissionsHealth report={zeroApp} />,
  );
  expect(zeroHtml).toContain("Some checks skipped");
  expect(zeroHtml).toContain("Skipped");
  expect(zeroHtml).not.toContain('role="alert"');

  expect(
    safeAlertLink(
      {
        kind: "bunny-statistics-permission-missing",
        severity: "warning",
        message:
          "Bunny key lacks Statistics permission: CPU, RAM and cost readings disabled.",
      },
      {
        csrfToken: "t",
        capabilities: { pool: [], installation: ["view-policy"] },
      },
    ),
  ).toEqual({ href: "#/settings/bunny", label: "Open settings →" });
});

test("createFleetCapacity displays Bunny permissions health for installation viewers and re-checks via ?checkPermissions=1", async () => {
  const originalFetch = globalThis.fetch;
  cleanup.push(() => {
    globalThis.fetch = originalFetch;
    resetQueries();
  });

  const missingReport: BunnyPermissionsReportView = {
    checkedAt: 1_800_000_000_000,
    probedAppId: "app-1",
    missingPermissions: ["Statistics"],
    checks: [
      { id: "listApps", label: "List apps", permission: "Read", status: "ok" },
      { id: "getApp", label: "Read app", permission: "Read", status: "ok" },
      {
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "missing-permission",
      },
      {
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "missing-permission",
      },
    ],
  };
  const okReport: BunnyPermissionsReportView = {
    checkedAt: 1_800_000_010_000,
    probedAppId: "app-1",
    missingPermissions: [],
    checks: [
      { id: "listApps", label: "List apps", permission: "Read", status: "ok" },
      { id: "getApp", label: "Read app", permission: "Read", status: "ok" },
      {
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "ok",
      },
      {
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "ok",
      },
    ],
  };

  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    requestedUrls.push(url);
    if (url === "/v1/policies/fleet") {
      return Response.json({
        revision: 1,
        applicationQuota: 20,
        fleetCeiling: 10,
        actorId: null,
        bunnyPermissions: missingReport,
      });
    }
    if (url === "/v1/policies/fleet?checkPermissions=1") {
      return Response.json({
        revision: 1,
        applicationQuota: 20,
        fleetCeiling: 10,
        actorId: null,
        bunnyPermissions: okReport,
      });
    }
    if (url === "/v1/fleet") return Response.json({ pools: [] });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  let rendered: ReactNode = null;
  const container = {
    hidden: true,
    querySelector: () => null,
  } as unknown as HTMLElement;
  const view = createFleetCapacity(container, {
    createContainerRoot: () => ({
      render(node) {
        rendered = node;
      },
    }),
  });

  view.setPage("bunny");
  // Installation read-only viewer sees Bunny API key permissions without the editable capacity form.
  await view.update({
    csrfToken: "tok",
    capabilities: { installation: ["view-policy"], pool: [] },
  });
  expect(container.hidden).toBe(false);
  const viewerHtml = renderToStaticMarkup(rendered);
  expect(viewerHtml).toContain("Bunny API key permissions");
  expect(viewerHtml).toContain("Missing Statistics");
  expect(viewerHtml).not.toContain("Save fleet capacity");

  // Triggering Re-check permissions hits ?checkPermissions=1 and updates the rendered status to OK.
  const button = find(
    rendered,
    ({ type, props }) =>
      type === IconButton && props.label === "Re-check Bunny permissions",
  );
  expect(button).toBeDefined();
  (button!.props.onClick as () => void)();
  await Bun.sleep(10);
  expect(requestedUrls).toContain("/v1/policies/fleet?checkPermissions=1");
  expect(renderToStaticMarkup(rendered)).toContain(
    "All checked permissions OK",
  );

  view.hide();
});

test("Runner setup shows the saved GitHub route without queue or token fields", () => {
  const html = renderToStaticMarkup(
    <RunnerConfiguration
      poolId="actions"
      session={{
        csrfToken: "tok",
        capabilities: {
          installation: [],
          pool: ["change-pool-queue", "change-agent-token"],
        },
      }}
      onSaved={() => {}}
      active={() => true}
      onReload={() => {}}
      initialLoaded={{
        podCeiling: defaultPodResourceCeiling,
        configuration: {
          revision: 1,
          routingBackend: "github",
          namePattern: "gh-%d",
          region: "DE",
          clusterId: null,
          queueId: null,
          queueKey: null,
        },
      }}
    />,
  );
  expect(html).toContain(
    '<option value="github" selected="">GitHub Actions</option>',
  );
  expect(html).toContain(">New GitHub routes allow all enabled repositories");
  const shared = renderRunnerSetup({ routingBackend: "shared" });
  expect(shared).not.toContain('name="poolMaxRunnersPerPod"');
  expect(shared).toContain("One runner per app");
  expect(html).not.toContain('name="queueId"');
  expect(html).not.toContain('name="agentToken"');
  expect(html).toMatch(
    /<input(?=[^>]*name="additionalRegions")(?=[^>]*disabled)[^>]*>/,
  );
});

function renderRunnerSetup(
  configuration: Partial<Configuration> | null = {},
  rollout?: { runners: number; outdated: number },
  savedWarnings: ComponentProps<
    typeof RunnerConfiguration
  >["savedWarnings"] = null,
) {
  return renderToStaticMarkup(
    <RunnerConfiguration
      poolId="pool-a"
      savedWarnings={savedWarnings}
      session={{
        csrfToken: "tok",
        capabilities: {
          installation: [],
          pool: [
            "set-runner-resources",
            "set-runner-name-pattern",
            "set-pool-region",
            "change-pool-queue",
            "change-agent-token",
          ],
        },
      }}
      onSaved={() => {}}
      active={() => true}
      onReload={() => {}}
      {...(configuration && {
        initialLoaded: {
          podCeiling: defaultPodResourceCeiling,
          configuration: {
            revision: 0,
            namePattern: "ci-%02d",
            region: "DE",
            clusterId: "cluster",
            queueId: "queue",
            queueKey: "ci-linux",
            ...configuration,
          },
          ...(rollout ? { rollout } : {}),
        },
      })}
    />,
  );
}

test("Runner setup shows name, region, size and routing first and keeps the rest in one Advanced section", () => {
  const html = renderRunnerSetup({ additionalRegions: ["SG", "LA"] });
  expect(html).toContain('value="SG, LA"');
  expect(html).toContain("Clear additional regions");
  for (const id of ["runner-configuration-agentToken", "confirm-queue-token"]) {
    expect(html).toContain(`for="${id}"`);
    expect(html).toContain(`aria-describedby="${id}-help"`);
    expect(html).toContain(`id="${id}-help"`);
  }
  for (const [label] of html.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/g))
    expect(label).not.toContain('role="img"');
  expect(html).not.toContain('name="imageVariant"');
  expect(html).not.toContain("Runner image");
  const advancedSection = /<div\b[^>]*data-slot="advanced-settings"[^>]*>/g;
  const advanced = html.search(advancedSection);
  for (const basic of [
    'name="namePattern"',
    'name="region"',
    'name="additionalRegions"',
    "Runner size limits",
    "Job routing",
  ]) {
    expect(html.indexOf(basic)).toBeGreaterThan(-1);
    expect(html.indexOf(basic)).toBeLessThan(advanced);
  }
  for (const extra of [
    "Add service",
    "Add persistent volume",
    'id="runner-configuration-remote-builder-buildkit-host"',
    "Add limits for one runner",
  ]) {
    expect(html.indexOf(extra)).toBeGreaterThan(advanced);
  }
  const sections = html.match(advancedSection) ?? [];
  expect(sections).toHaveLength(1);
  // Collapsed unless the pool already uses one of its settings.
  expect(sections[0]).toContain('data-state="closed"');
  expect(
    renderRunnerSetup({ volumes: [{ name: "cache", sizeGb: 10 }] }).match(
      advancedSection,
    )?.[0],
  ).toContain('data-state="open"');
});

test("Only a distinct Buildkite queue in the same cluster can roll with running agents", () => {
  const saved = {
    clusterId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
    queueId: "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb",
    queueKey: "ci-old",
  };
  const next = {
    clusterId: saved.clusterId.toUpperCase(),
    queueId: "cccccccc-cccc-4ccc-cccc-cccccccccccc",
    queueKey: "ci-new",
  };
  expect(queueChangeMode(saved, "buildkite", next, 3)).toBe("roll");
  expect(queueChangeMode(saved, "buildkite", next, 0)).toBe("none");
  expect(queueChangeMode(saved, "buildkite", saved, 3)).toBe("none");
  for (const edit of [
    { clusterId: next.queueId },
    { queueId: saved.queueId.toUpperCase() },
    { queueId: "partial" },
    { queueKey: saved.queueKey.toUpperCase() },
    { queueKey: "" },
  ]) {
    expect(queueChangeMode(saved, "buildkite", { ...next, ...edit }, 3)).toBe(
      "stop",
    );
  }
  for (const route of ["shared", "github"] as const) {
    expect(queueChangeMode(saved, route, next, 3)).toBe("stop");
    expect(
      queueChangeMode(
        { ...saved, routingBackend: route },
        "buildkite",
        next,
        3,
      ),
    ).toBe("stop");
  }
});

test("Runner setup reports remaining old runners and locks routing while allowing token repair", () => {
  const paused = {
    revision: 2,
    queue: { clusterId: "cluster", queueId: "queue", queueKey: "ci-linux" },
    details: [
      { code: "queue-dispatch-paused", message: "Dispatch is paused." },
    ],
  };
  const unavailable = renderRunnerSetup(null, undefined, paused);
  expect(unavailable).toContain("Reload setup");
  expect(unavailable).toContain("Saved with 1 warning for ci-linux");
  expect(unavailable).toContain("If dispatch is still paused");
  const completed = renderRunnerSetup(
    { revision: 3, agentTokenRevision: 2 },
    { runners: 5, outdated: 0 },
    paused,
  );
  expect(completed).toContain("Paused at save");
  expect(completed).toContain(
    "Job dispatch was paused when you saved this queue.",
  );
  expect(completed).not.toContain("Dispatch is paused.");
  expect(completed).toContain("If dispatch is still paused");
  const newer = renderRunnerSetup(
    { revision: 3, agentTokenRevision: 2, queueKey: "ci-next" },
    undefined,
    paused,
  );
  expect(newer).not.toContain("If dispatch is still paused");
  expect(newer).not.toContain("Paused at save");
  expect(
    renderRunnerSetup(
      { revision: 3, agentTokenRevision: 3 },
      undefined,
      paused,
    ),
  ).not.toContain("Paused at save");
  const html = renderRunnerSetup(
    {
      revision: 3,
      agentTokenRevision: 2,
      previousQueue: {
        clusterId: "cluster",
        queueId: "old-id",
        queueKey: "ci-old",
        runners: 2,
      },
    },
    { runners: 5, outdated: 3 },
    paused,
  );
  expect(html).toContain("Paused at save");
  expect(html).toContain("Saved with 1 warning");
  expect(html.replace(/<[^>]+>/g, "")).toContain("2 runners still on ci-old");
  expect(html).toContain("ci-linux");
  expect(html).not.toContain("old-id");
  expect(html).toContain("destination queue with run_jobs permission");
  const field = (name: string) =>
    html.match(new RegExp(`<(?:select|input)[^>]*name="${name}"[^>]*>`))?.[0];
  for (const name of ["routingBackend", "clusterId", "queueId", "queueKey"]) {
    expect(field(name)).toContain('disabled=""');
  }
  expect(field("agentToken")).toContain('type="password"');
  expect(field("agentToken")).not.toContain('disabled=""');
  expect(html).not.toContain('id="confirm-queue-roll"');
});

test("Runner setup builds sizes, detail cards, help tips and Advanced from shared components", () => {
  const html = renderRunnerSetup({
    runnerResources: {
      limits: { cpuMillis: 2_000, memoryMiB: 8_192 },
      overrides: [{ slot: 2, cpuMillis: 1_000 }],
    },
  });
  // Quick sizes are evenly sized choice buttons: name over spec, the rest in a tooltip.
  const group = html.match(
    /<div[^>]*role="group" aria-labelledby="poolLimit-quick-sizes">([\s\S]*?)<\/div>/,
  )?.[1];
  expect(group).toBeDefined();
  const presets = [
    ...(group ?? "").matchAll(
      /data-hint="([^"]+)"[^>]*><button([^>]*)><span>([^<]+)<\/span><span[^>]*>([^<]+)<\/span><\/button>/g,
    ),
  ];
  expect(presets.map(([, , , name]) => name)).toEqual([
    "Slim",
    "Compact",
    "Standard",
    "Large",
    "XL",
  ]);
  for (const [, , attributes] of presets) {
    expect(attributes).toContain("min-h-11 w-full flex-col");
    expect(attributes).toContain("aria-pressed=");
  }
  expect(presets[1]?.[1]).toBe("Recommended for Pullfrog");
  expect(presets[2]?.[4]).toBe("2 cores / 8 GB");
  expect(presets[2]?.[2]).toContain('aria-pressed="true"');
  const visible = (group ?? "")
    .replace(/<span[^>]*hidden=""[^>]*>[^<]*<\/span>/g, "")
    .replace(/<[^>]+>/g, " ");
  expect(visible).not.toContain("like ");
  expect(visible).not.toContain("Pullfrog");
  expect(html).toMatch(
    /<span id="poolLimit-quick-sizes">Quick runner sizes<\/span><button[^>]*aria-label="Each size sets CPU/,
  );
  // Resulting runner size and Planned layout are shared Panels, not page-local boxes.
  for (const [panel, heading] of [
    ["resulting-size", "Resulting runner size"],
    ["planned-layout", "Planned layout"],
  ])
    expect(html).toMatch(
      new RegExp(
        `<div data-slot="panel"[^>]*data-panel="${panel}"[^>]*>[\\s\\S]*?${heading}`,
      ),
    );
  expect(
    html.slice(0, html.indexOf('data-slot="advanced-settings"')),
  ).not.toContain("rounded-md border border-[var(--border)]");
  expect(html).toContain(
    '<dd>2 cores<span class="block text-[length:var(--text-xs)] font-normal text-[var(--muted)]">25% of Bunny&#x27;s maximum CPU</span></dd>',
  );
  // Each help tip sits beside the label it explains.
  expect(html).toMatch(
    /<legend><span[^>]*>Runner size limits<button[^>]*aria-label="Leave blank to use Bunny/,
  );
  expect(html).toMatch(
    /<label[^>]*for="overrideSlot0">Runner number<\/label><button[^>]*aria-label="Runner number help"/,
  );
  expect(html).toContain('aria-describedby="overrideSlot0-help"');
  expect(html).not.toContain("override-runner-help");
  // Advanced is the shared styled disclosure.
  expect(html).toMatch(
    /<div[^>]*data-slot="advanced-settings"[^>]*class="grid min-w-0 rounded-\[var\(--radius\)\] border[^"]*"[^>]*><div data-slot="advanced-settings-header"/,
  );
  expect(html).not.toMatch(/<details|<summary/);
});

test("Runner setup saves on a running pool and shows the rollout like a release update", () => {
  const idle = renderRunnerSetup({}, { runners: 3, outdated: 0 });
  expect(idle).not.toContain("Stop the pool");
  expect(idle).toContain("Changes roll out to runners as they become idle.");
  expect(idle).not.toContain("Updating");
  expect(idle).not.toMatch(/<fieldset[^>]* disabled=""/);
  const rolling = renderRunnerSetup({}, { runners: 3, outdated: 2 });
  expect(rolling).toContain("Updating · 1 of 3 runners");
  expect(rolling).not.toContain("Stop the pool");
});

test("the installation checklist gives exact DNS, HTTPS and OAuth instructions", () => {
  const domains = {
    publicUrl: "https://ci.example.org",
    extraHosts: ["old.example.org"],
    cnameTarget: "zone.example.org",
    callbackUrl: "https://ci.example.org/auth/github/callback",
  };
  const shown = renderToStaticMarkup(
    <DomainSettings domains={domains} secureOrigin={domains.publicUrl} />,
  );
  expectSettingsTemplate(shown, "domain", 0);
  for (const text of [
    "CNAME",
    domains.cnameTarget,
    domains.callbackUrl,
    "old.example.org",
    "HTTPS active",
    "Redeploy",
  ]) {
    expect(shown).toContain(text);
  }
  expect(
    renderToStaticMarkup(
      <DomainSettings
        domains={domains}
        secureOrigin="https://old.example.org"
      />,
    ),
  ).toContain("Unverified");
  // Every value is read-only and comes from the deployment configuration.
  expect(shown).toContain(">Read-only<");
  expect(shown).toContain("deployment configuration");
  expect(shown.match(/<input[^>]*readOnly=""/g)).toHaveLength(3);
  // The public URL stays a link to the dashboard host.
  expect(shown).toContain(
    '<a class="break-all" href="https://ci.example.org">',
  );
  expect(shown).not.toContain("See Hostnames in Bunny");
  // The callback has a copy button beside its field.
  expect(shown).toMatch(
    /id="manager-callback"[^>]*>[\s\S]*?data-slot="copy-button"[^>]*aria-label="Copy GitHub OAuth callback URL"/,
  );
  // Without a configured CNAME target, link straight to Bunny's hostnames.
  const { cnameTarget: _cname, ...unknownTarget } = domains;
  const linked = renderToStaticMarkup(
    <DomainSettings domains={unknownTarget} />,
  );
  expect(linked).toMatch(
    new RegExp(
      '<a href="' +
        bunnyHostnamesUrl +
        '" target="_blank" rel="noopener noreferrer"[^>]*>[\\s\\S]*?<span>See Hostnames in Bunny</span></a>',
    ),
  );
  expect(linked.match(/<input[^>]*readOnly=""/g)).toHaveLength(2);
});

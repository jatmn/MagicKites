import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { createOperationRoutes } from "../manager/server/operations.ts";
import { createPolicyRoutes } from "../manager/server/policies.ts";
import { createPool } from "../../packages/control/store/operations.ts";
import {
  defaultPodResourceCeiling,
  RUNNER_IMAGE_VARIANTS,
} from "../../packages/control/store/runner-resources.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import {
  bunnyKeyRotationRunbookUrl,
  BunnyPermissionsHealth,
  DomainSettings,
  createFleetCapacity,
  FleetCeilingMeter,
  fleetCeilingUtilization,
  type BunnyPermissionsReportView,
} from "./fleet-capacity.tsx";
import { safeAlertLink } from "./activity-model.ts";
import {
  MaintenanceImpactPanel,
  MaintenanceSummaryStrip,
} from "./fleet-maintenance.tsx";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import {
  PoolsPanel,
  powerChangeMessage,
  type PoolPowerState,
  type PoolPowerTarget,
  type PowerControls,
} from "./fleet-view.tsx";
import {
  ImageVariantSection,
  Override,
  PoolBurstinessCard,
  PoolSettingsHeader,
  refusal,
  resolveSelectedImageVariant,
  SaveStatus,
  Scaling,
  ScalingLimits,
  submitScalingPolicy,
  type PoolPowerBridge,
  type PoolPowerSnapshot,
} from "./pool-settings.tsx";
import { RunnerConfiguration } from "./pool-configuration.tsx";
import { resetQueries } from "./queries.ts";
import {
  policyFromFields,
  scalingFields,
  scalingProfileDraft,
  type SettingsView,
} from "./settings-model.ts";
import type { AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { IconButton } from "./ui/icon-button.tsx";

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
  const scaling = renderToStaticMarkup(
    <Scaling
      current={settings}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={status("scaling-policy")}
    />,
  );
  expect(scaling).toContain("<dt>Runners allowed now</dt><dd>2</dd>");
  expect(scaling).toContain("<dt>Maximum runners right now</dt><dd>2</dd>");
  expect(scaling).toContain("<dt>Maximum runners</dt><dd>2</dd>");
  expect(scaling).not.toContain("under Capacity");
  const footer = scaling.slice(scaling.indexOf("Save scaling"));
  expect(footer).toContain(`data-tone="error">${feedback.text}</p>`);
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

test("the pool card's scaling warnings open that pool's settings", async () => {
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
  const {
    pools: [missing, capped],
  } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const power = {
    changes: new Map(),
    gates: undefined,
    allowed: () => false,
    change: () => {},
  };
  const panel = (pool: Pool, settings?: (pool: Pool) => void) => (
    <PoolsPanel
      pool={pool}
      status=""
      actions={{ deleting: new Set(), power, settings }}
    />
  );
  const openButton = (pool: Pool, settings: (pool: Pool) => void) =>
    find(
      panel(pool, settings),
      ({ type, props }) =>
        type === IconButton &&
        props.label === `Open pool settings for ${pool.name}`,
    );

  expect(renderToStaticMarkup(panel(missing!, () => {}))).toMatch(
    /Automatic scaling is paused because no scaling policy is saved\.<\/p><button[^>]*aria-label="Open pool settings for Pool"[^>]*title="Open settings for Pool"/,
  );
  expect(renderToStaticMarkup(panel(missing!))).not.toContain(
    "Open pool settings for Pool",
  );
  expect(renderToStaticMarkup(panel(capped!, () => {}))).toContain(
    "Scaling asks for 3 runners, but this pool&#x27;s maximum runners right now is 2.",
  );

  for (const pool of [missing!, capped!]) {
    const open = mock((_pool: Pool) => {});
    (openButton(pool, open)!.props.onClick as () => void)();
    expect(open).toHaveBeenCalledWith(pool);
  }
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
    save: async () => {},
    message: () => {},
    status: saved,
  };
  const shown = renderToStaticMarkup(<Override {...props} reporting />);
  expect(shown).toContain(">Saved.</p>");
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
  const form = renderToStaticMarkup(
    <Scaling
      current={current}
      draft={{ fixedCount: "2" }}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
    />,
  );
  expect(form).toContain("Runners without schedule · 2");
  expect(form).toContain("During working hours · 4");
  expect(form).toMatch(
    /<button[^>]*disabled=""[^>]*>(?:<svg[\s\S]*?<\/svg>)?<span>Scale to zero · tuned to your jobs<\/span><\/button>/,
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
  const form = renderToStaticMarkup(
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
    />,
  );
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
  const html = renderToStaticMarkup(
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
      activityReport={report}
    />,
  );
  expect(html).toContain("Last 24 hours");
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

test("places Mode, Runners, and inline limits before the collapsed presets and Last 24 hours section", async () => {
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
  const element = (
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
      activityReport={report}
      onOpenCapacity={openCapacity}
    />
  );
  const html = renderToStaticMarkup(element);

  const modeIdx = html.indexOf('name="mode"');
  const runnersIdx = html.indexOf('name="fixedCount"');
  const limitsIdx = html.indexOf('class="scaling-limits"');
  const saveIdx = html.indexOf("Save scaling");
  const presetsIdx = html.indexOf('<details class="profile-preview"');
  const burstinessIdx = html.indexOf("Last 24 hours");

  expect(modeIdx).toBeGreaterThan(-1);
  expect(runnersIdx).toBeGreaterThan(modeIdx);
  expect(limitsIdx).toBeGreaterThan(runnersIdx);
  expect(saveIdx).toBeGreaterThan(limitsIdx);
  expect(presetsIdx).toBeGreaterThan(saveIdx);
  expect(burstinessIdx).toBeGreaterThan(presetsIdx);
  // Presets & Last 24 hours starts collapsed so core controls stay visible without scrolling.
  expect(html).not.toMatch(/<details class="profile-preview"[^>]*\bopen\b/);
  expect(html).toContain("Max 4");
  expect(html).toContain("<dt>Runners allowed now</dt><dd>4</dd>");
  expect(html).toContain("<dt>Maximum runners right now</dt><dd>4</dd>");
  expect(html).toContain("<dt>Maximum runners</dt><dd>5</dd>");
  expect(html).toContain("Edit limits");

  const editLimits = find(
    <ScalingLimits current={current} onOpenCapacity={openCapacity} />,
    ({ type, props }) => type === IconButton && props.label === "Edit limits",
  );
  expect(editLimits).toBeDefined();
  (editLimits!.props.onClick as () => void)();
  expect(openCapacity).toHaveBeenCalledTimes(1);
});

test("GitHub-only scaling offers queue presets alongside Fixed and Activity", async () => {
  const current = await (await poolRoutes(3)).settings();
  const html = renderToStaticMarkup(
    <Scaling
      current={{ ...current, routingBackend: "github" }}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
    />,
  );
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
  const unconfiguredHtml = renderToStaticMarkup(
    <Scaling
      current={settings}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={save}
      message={message}
      status={null}
    />,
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
  const invalidHtml = renderToStaticMarkup(
    <Scaling
      current={{ ...settings, scalingInvalid: true }}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
    />,
  );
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
  const chosenHtml = renderToStaticMarkup(
    <Scaling
      current={settings}
      draft={{ mode: "fixed" }}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={chosenSave}
      message={() => {}}
      status={null}
    />,
  );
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
  const opMaxHtml = renderToStaticMarkup(
    <Scaling
      current={clampedByOpMax}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
    />,
  );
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
  const ceilingHtml = renderToStaticMarkup(
    <Scaling
      current={clampedByCeiling}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
    />,
  );
  expect(ceilingHtml).toContain(
    "Number of runners is saved as 5, limited to 2 by both Maximum runners and Maximum runners right now.",
  );

  // When operatingMaximum is unset (null) and adminCeiling limits, names the maximum runners limit specifically.
  const ceilingOnlyHtml = renderToStaticMarkup(
    <Scaling
      current={{ ...clampedByCeiling, operatingMaximum: null }}
      draft={{}}
      setDraft={() => {}}
      conflicting={null}
      reapply={() => {}}
      enabled
      save={async () => {}}
      message={() => {}}
      status={null}
    />,
  );
  expect(ceilingOnlyHtml).toContain(
    "Number of runners is saved as 5, limited to 2 by Maximum runners.",
  );
});

test("Pool settings header updates live from On to Draining to Off via PoolPowerBridge without reopening", async () => {
  const pool = await poolRoutes(3);
  const initial = await pool.settings();
  expect(initial.powerOff).toBe(false);

  // Simulate live fleet power state and runner action gates updated on poll/SSE after a power toggle.
  let livePower: PoolPowerState = { off: false, remaining: 0 };
  let liveGates: FleetResponse["runnerActions"] = {
    writesEnabled: false,
    missingRetirementChecks: [],
  };
  let liveChange: { pending: boolean; message: string } | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  let lastToggle: Promise<boolean> | null = null;
  const bridge: PoolPowerBridge = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: (): PoolPowerSnapshot => ({
      poolName: "Linux Pool",
      power: livePower,
      change: liveChange,
      gates: liveGates,
    }),
    toggle: async (_target, off) => {
      liveChange = {
        pending: true,
        message: `Turning pool ${off ? "on" : "off"}…`,
      };
      notify();
      const response = await pool.power(!off);
      expect(response.status).toBe(202);
      liveChange = {
        pending: false,
        message: await powerChangeMessage(response, off),
      };
      // Live fleet refresh reports 2 runners still draining when turned off, 0 when turned on.
      livePower = off
        ? { off: false, remaining: 0 }
        : { off: true, remaining: 2 };
      notify();
      return response.ok || response.status === 409;
    },
  };

  let currentSnapshot = bridge.snapshot();
  const unsubscribe = bridge.subscribe(() => {
    currentSnapshot = bridge.snapshot();
  });
  cleanup.push(unsubscribe);

  const controlsFor = (
    snapshot: PoolPowerSnapshot,
    allowed: (off: boolean) => boolean = () => true,
  ): PowerControls<PoolPowerTarget> => {
    const changes = new Map<string, { pending: boolean; message: string }>();
    if (snapshot.change) changes.set(initial.poolId, snapshot.change);
    return {
      changes,
      allowed,
      change: (target, off, revision) => {
        lastToggle = bridge.toggle(target, off, revision);
      },
      gates: snapshot.gates,
    };
  };

  // Read-only viewer sees the switch state disabled.
  const viewerHtml = renderToStaticMarkup(
    <PoolSettingsHeader
      view={initial}
      poolName={currentSnapshot.poolName}
      livePower={currentSnapshot.power}
      powerControls={controlsFor(currentSnapshot, () => false)}
    />,
  );
  expect(viewerHtml).toMatch(
    /role="switch"[^>]*aria-checked="true"[^>]*aria-label="Pool Linux Pool power"[^>]*data-state="on"[^>]*data-readonly="true"[^>]*disabled=""/,
  );

  // Operator toggles pool off through the modal header switch -> hits PUT /v1/pools/{id}/power.
  const onHeader = (
    <PoolSettingsHeader
      view={initial}
      poolName={currentSnapshot.poolName}
      livePower={currentSnapshot.power}
      powerControls={controlsFor(currentSnapshot)}
    />
  );
  const onSwitch = find(onHeader, (el) => el.props.role === "switch");
  expect(onSwitch).toBeDefined();
  (onSwitch!.props.onClick as () => void)();
  expect(await lastToggle!).toBe(true);

  // Without reopening or passing a static drainingCount, live snapshot now shows Shutting down 2 + writes-disabled warning.
  const turnedOff = await pool.settings();
  expect(turnedOff.powerOff).toBe(true);
  const drainingHtml = renderToStaticMarkup(
    <PoolSettingsHeader
      view={turnedOff}
      poolName={currentSnapshot.poolName}
      livePower={currentSnapshot.power}
      powerControls={controlsFor(currentSnapshot)}
    />,
  );
  expect(drainingHtml).toMatch(
    /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Pool Linux Pool power \(Shutting down 2 runners\)"[^>]*data-state="draining"[^>]*>.*?>Shutting down<\/span><\/button>/,
  );
  expect(drainingHtml).toContain(
    "Runners will shut down once changes to Bunny are turned on.",
  );
  expect(drainingHtml).toContain(
    "Pool turned off. Follow shutdown progress here.",
  );

  // Once writes are enabled and runners finish shutting down, live snapshot updates the open dialog to Off.
  liveGates = { writesEnabled: true, missingRetirementChecks: [] };
  livePower = { off: true, remaining: 0 };
  liveChange = undefined;
  notify();
  const drainedHtml = renderToStaticMarkup(
    <PoolSettingsHeader
      view={turnedOff}
      poolName={currentSnapshot.poolName}
      livePower={currentSnapshot.power}
      powerControls={controlsFor(currentSnapshot)}
    />,
  );
  expect(drainedHtml).toMatch(
    /role="switch"[^>]*aria-checked="false"[^>]*data-state="off"[^>]*>.*?>Off<\/span><\/button>/,
  );
  expect(drainedHtml).not.toContain(
    "Runners will shut down once changes to Bunny are turned on.",
  );
  expect(drainedHtml).toContain(
    "This pool is off. Saved settings apply when it is turned on.",
  );

  // Toggle back on through the same switch.
  lastToggle = null;
  const offHeader = (
    <PoolSettingsHeader
      view={turnedOff}
      poolName={currentSnapshot.poolName}
      livePower={currentSnapshot.power}
      powerControls={controlsFor(currentSnapshot)}
    />
  );
  const offSwitch = find(offHeader, (el) => el.props.role === "switch");
  (offSwitch!.props.onClick as () => void)();
  expect(await lastToggle!).toBe(true);
  expect((await pool.settings()).powerOff).toBe(false);
  expect(currentSnapshot.power).toEqual({ off: false, remaining: 0 });
  expect(currentSnapshot.change?.message).toBe(
    "Pool turned on. No scaling settings are saved, so no runners will start.",
  );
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

  await view.update(session);
  expect(renderToStaticMarkup(rendered)).toContain("7 / 10");

  // Force a reload where /v1/fleet returns 503 while /v1/policies/fleet succeeds: stale utilization must clear.
  resetQueries();
  await view.update(session);
  const afterError = renderToStaticMarkup(rendered);
  expect(afterError).toContain("Save fleet capacity");
  expect(afterError).not.toContain("7 / 10");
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
  expect(warnMeter).toContain("17 / 20");
  expect(warnMeter).toContain("85%");
  expect(warnMeter).toContain("3 more runners allowed");
  expect(warnMeter).toContain("above the Bunny app limit (18)");
  expect(warnMeter).toContain('<section class="mb-3 grid gap-2.5"');
  expect(warnMeter).toContain("notice !mb-0");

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
  expect(impactHtml).toContain("2 busy · 2 idle · 1 shutting down");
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
    "CPU, memory, and cost readings are turned off until the key is replaced",
  );
  expect(missingHtml).toContain("HTTP 403 · scopedApiKey.forbidden");
  expect(missingHtml).toContain(bunnyKeyRotationRunbookUrl);
  expect(missingHtml).toContain("Re-check permissions");
  expect(missingHtml.toLowerCase()).not.toContain("ceiling");

  const zoneOnly = renderToStaticMarkup(
    <BunnyPermissionsHealth
      report={{
        ...missingStats,
        checks: [],
        missingPermissions: ["DnsZone.Read", "PullZone.Read"],
      }}
    />,
  );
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
    safeAlertLink({
      kind: "bunny-statistics-permission-missing",
      severity: "warning",
      message:
        "Bunny key lacks Statistics permission: CPU, RAM and cost readings disabled.",
    }),
  ).toEqual({ href: "#/settings", label: "Open settings →" });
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
  const findButton = (
    node: ReactNode,
  ): { props: { onClick?: () => void } } | null => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findButton(child);
        if (hit) return hit;
      }
      return null;
    }
    const element = node as {
      props?: { children?: ReactNode; onClick?: () => void };
      type?: unknown;
    };
    if (typeof element.type === "function") {
      const renderedChild = (element.type as (props: unknown) => ReactNode)(
        element.props,
      );
      return findButton(renderedChild);
    }
    if (
      element.type === "button" &&
      typeof element.props?.onClick === "function"
    ) {
      return { props: element.props };
    }
    return element.props?.children ? findButton(element.props.children) : null;
  };
  const button = findButton(rendered);
  expect(button).not.toBeNull();
  button!.props.onClick!();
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
      dismiss={() => {}}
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
  expect(html).not.toContain('name="queueId"');
  expect(html).not.toContain('name="agentToken"');
});

test("PoolSettings ImageVariantSection and RunnerConfiguration render all image variants, default to Base, and submit changes", async () => {
  const pool = await poolRoutes(2);
  const initialSettings = await pool.settings();
  expect(initialSettings.imageVariant).toBeUndefined();

  // PoolSettings ImageVariantSection renders all variants and defaults to Base (default).
  const settingsHtml = renderToStaticMarkup(
    <ImageVariantSection
      current={initialSettings}
      enabled
      save={async () => {}}
      status={null}
    />,
  );
  expect(settingsHtml).toContain('name="imageVariant"');
  expect(settingsHtml).toMatch(
    /<option value="base" selected="">Base \(default\) — Standard Linux runner image<\/option>/,
  );
  for (const variant of RUNNER_IMAGE_VARIANTS) {
    expect(settingsHtml).toContain(`<option value="${variant.id}"`);
    expect(settingsHtml).toContain(variant.workload);
  }
  expect(settingsHtml).toContain("Save image variant");

  // RunnerConfiguration renders the same variant picker with the pool's saved variant selected.
  const configHtml = renderToStaticMarkup(
    <RunnerConfiguration
      poolId="pool-a"
      session={{
        csrfToken: "tok",
        capabilities: {
          installation: [],
          pool: ["set-runner-resources", "set-runner-name-pattern"],
        },
      }}
      onSaved={() => {}}
      active={() => true}
      dismiss={() => {}}
      initialLoaded={{
        podCeiling: defaultPodResourceCeiling,
        configuration: {
          revision: 0,
          namePattern: "ci-%02d",
          region: "DE",
          clusterId: "cluster",
          queueId: "queue",
          queueKey: "ci-linux",
          imageVariant: "rust",
        },
      }}
    />,
  );
  expect(configHtml).toContain('name="imageVariant"');
  expect(configHtml).toMatch(
    /<option value="rust" selected="">Rust — Base image with Rust and Cargo preinstalled<\/option>/,
  );
  expect(configHtml).toContain(
    "Rust crates, Cargo builds, Clippy checks, and workspace test suites.",
  );

  // Submitting an image variant update through PUT /v1/pools/pool-a/configuration persists and appears in GET /settings.
  const directory = mkdtempSync(join(tmpdir(), "pool-settings-variant-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(
    join(directory, "store.sqlite"),
    undefined,
    { synchronous: "OFF" },
  );
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-settings-variant", 60_000)!);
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
    adminCeiling: 2,
    actorId: "1234",
    now: Date.now(),
    namePrefix: "ci-",
  });
  const operations = createOperationRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
    writesEnabled: false,
    verified: new Set(),
    organization: "org",
    secrets: undefined as never,
    listApps: async () => [],
    preflightAgentToken: undefined as never,
    queueKey: undefined as never,
  });
  const policies = createPolicyRoutes({
    readPrincipal: async () => admin,
    grants,
    store,
  });

  const update = await operations(
    put("/v1/pools/pool-a/configuration", { revision: 0, imageVariant: "cpp" }),
  );
  expect(update.status).toBe(200);
  const refreshed = (
    (await (
      await policies(
        new Request("https://example.invalid/v1/pools/pool-a/settings"),
      )
    ).json()) as {
      settings: SettingsView;
    }
  ).settings;
  expect(refreshed.imageVariant).toBe("cpp");

  const updatedHtml = renderToStaticMarkup(
    <ImageVariantSection
      current={refreshed}
      enabled
      save={async () => {}}
      status={null}
    />,
  );
  expect(updatedHtml).toMatch(
    /<option value="cpp" selected="">C\/C\+\+ — Base image with C and C\+\+ compilers and CMake preinstalled<\/option>/,
  );

  // Concurrent admin revision update resets any stale local draft so saving cannot overwrite the newer server variant.
  const localDraft = {
    revision: 1,
    saved: "cpp" as const,
    value: "lua" as const,
  };
  expect(
    resolveSelectedImageVariant(localDraft, {
      revision: 1,
      imageVariant: "cpp",
    }),
  ).toEqual({
    saved: "cpp",
    selected: "lua",
  });
  expect(
    resolveSelectedImageVariant(localDraft, {
      revision: 2,
      imageVariant: "rust",
    }),
  ).toEqual({
    saved: "rust",
    selected: "rust",
  });
  expect(
    resolveSelectedImageVariant(localDraft, {
      revision: 2,
      imageVariant: null,
    }),
  ).toEqual({
    saved: "base",
    selected: "base",
  });

  // PoolCard surfaces non-default imageVariant as a badge.
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [
      {
        id: "pool-rust",
        revision: 1,
        name: "Rust Pool",
        queue: "ci-rust",
        region: "DE",
        imageVariant: "rust",
        inFlight: 0,
        lastObservedAt: null,
        queueAgents: [],
        current: { runners: [] },
      },
    ],
  });
  const {
    pools: [rustPool],
  } = (await (
    await route(new Request("https://example.invalid/v1/fleet"))
  ).json()) as FleetResponse;
  const cardHtml = renderToStaticMarkup(
    <PoolsPanel
      pool={rustPool!}
      status=""
      actions={{
        deleting: new Set(),
        power: {
          changes: new Map(),
          gates: undefined,
          allowed: () => false,
          change: () => {},
        },
      }}
    />,
  );
  expect(cardHtml).toContain("Rust image");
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
});

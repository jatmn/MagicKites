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
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import type { FleetResponse, Pool } from "./fleet-model.ts";
import { PoolsPanel, powerChangeMessage } from "./fleet-view.tsx";
import { Override, refusal, SaveStatus, Scaling } from "./pool-settings.tsx";
import { policyFromFields, scalingFields, scalingProfileDraft, type SettingsView } from "./settings-model.ts";
import { Button } from "./ui/button.tsx";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

const admin = { githubUserId: 1234, login: "admin", role: "admin" } as const;
const grants = new GitHubGrants("1234:admin:*");
const put = (path: string, body: unknown) => new Request(`https://example.invalid${path}`, {
  method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

async function poolRoutes(adminCeiling: number) {
  const directory = mkdtempSync(join(tmpdir(), "pool-settings-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(directory, "store.sqlite"), undefined, { synchronous: "OFF" });
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-settings-test", 60_000)!);
  await createPool(store, {
    poolId: "pool-a", orgSlug: "org", clusterId: "cluster", queueId: "queue", queueKey: "ci-linux", region: "DE",
    registryId: "1", namePattern: "ci-%02d", encryptedAgentToken: new Uint8Array([1]), desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest: `sha256:${"b".repeat(64)}` }, adminCeiling,
    actorId: "1234", now: Date.now(), namePrefix: "ci-",
  });
  const policies = createPolicyRoutes({ readPrincipal: async () => admin, grants, store });
  // The power route reads only the principal, grants and store.
  const operations = createOperationRoutes({
    readPrincipal: async () => admin, grants, store, writesEnabled: false, verified: new Set(), organization: "org",
    secrets: undefined as never, listApps: async () => [], preflightAgentToken: undefined as never, queueKey: undefined as never,
  });
  const settings = async () => (await (await policies(new Request("https://example.invalid/v1/pools/pool-a/settings"))).json() as {
    settings: SettingsView;
  }).settings;
  return {
    settings,
    save: (setting: string, body: unknown) => policies(put(`/v1/pools/pool-a/${setting}`, body)),
    power: (off: boolean) => operations(put("/v1/pools/pool-a/power", { off, revision: store.listPools("*")[0]!.revision })),
  };
}

/** Expand function components without rendering, to reach an element's handlers. */
function find(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node)) return node;
  if (typeof node.type === "function") return find((node.type as (props: unknown) => ReactNode)(node.props), match);
  return find(node.props.children as ReactNode, match);
}

const fixedPolicy = (fixedCount: number) => ({ mode: "fixed", fixedCount, shutdownQuietMinutes: 10, runnerRefreshMinutes: null });

test("a refused scaling save names the field and limit next to Save policy", async () => {
  const pool = await poolRoutes(2);
  const settings = await pool.settings();
  const refused = await pool.save("scaling-policy", { revision: settings.policyRevision, policy: fixedPolicy(3) });
  expect(refused.status).toBe(400);
  const feedback = await refusal(refused, "scaling-policy");
  expect(feedback.text).toBe("Runners (Fixed): Enter a whole number between 1 and 2.");

  const target = { current: null };
  const status = (section: "scaling-policy" | "operating-limit") =>
    <SaveStatus feedback={feedback} section={section} pending={false} target={target} />;
  const scaling = renderToStaticMarkup(<Scaling current={settings} draft={{}} setDraft={() => {}} conflicting={null}
    reapply={() => {}} enabled save={async () => {}} message={() => {}} status={status("scaling-policy")} />);
  expect(scaling).toContain("Runner counts can be at most 2, the operating maximum under Capacity.");
  const footer = scaling.slice(scaling.indexOf("Save policy"));
  expect(footer).toContain(`data-tone="error">${feedback.text}</p>`);
  expect(renderToStaticMarkup(status("operating-limit"))).not.toContain(feedback.text);

  const limit = await pool.save("operating-limit", { revision: settings.policyRevision, operatingMaximum: 5 });
  expect((await refusal(limit, "operating-limit")).text).toBe("Operating maximum: Enter a whole number between 0 and 2.");
});

test("turning a pool on says whether its saved scaling policy will start runners", async () => {
  const pool = await poolRoutes(2);
  expect(await powerChangeMessage(await pool.power(true), false)).toBe("Pool turned off. Follow its drain progress here.");
  expect(await powerChangeMessage(await pool.power(false), true))
    .toBe("Pool turned on. No scaling policy is saved, so no runners will start.");

  expect((await pool.power(true)).status).toBe(202);
  const { policyRevision } = await pool.settings();
  expect((await pool.save("scaling-policy", { revision: policyRevision, policy: fixedPolicy(1) })).status).toBe(200);
  expect(await powerChangeMessage(await pool.power(false), true)).toBe("Pool turned on. Saved settings apply.");
  expect(await powerChangeMessage(new Response(null, { status: 409 }), true))
    .toBe("The pool changed. Review its latest state before trying again.");
});

test("the pool card's scaling warnings open that pool's settings", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [{
      id: "pool", revision: 0, name: "Pool", queue: "queue", region: "region", inFlight: 0, lastObservedAt: null,
      queueAgents: [], current: { runners: [] }, control: { policyNotice: { at: 0, issues: ["missing-scaling-policy"] } },
    }, {
      id: "capped", revision: 3, name: "Capped", queue: "queue", region: "region", inFlight: 2, desired: 2,
      capped: { requested: 3, maximum: 2 }, lastObservedAt: null, queueAgents: [], current: { runners: [] },
    }],
  });
  const { pools: [missing, capped] } = await (await route(new Request("https://example.invalid/v1/fleet"))).json() as FleetResponse;
  const power = { changes: new Map(), gates: undefined, allowed: () => false, change: () => {} };
  const panel = (pool: Pool, settings?: (pool: Pool) => void) =>
    <PoolsPanel pool={pool} status="" actions={{ deleting: new Set(), power, settings }} />;
  const openButton = (pool: Pool, settings: (pool: Pool) => void) =>
    find(panel(pool, settings), ({ type, props }) => type === Button && props.children === "Open Settings");

  expect(renderToStaticMarkup(panel(missing!, () => {})))
    .toMatch(/Automatic scaling is paused because no scaling policy is saved\.<\/p><button[^>]*>Open Settings</);
  expect(renderToStaticMarkup(panel(missing!))).not.toContain("Open Settings");
  expect(renderToStaticMarkup(panel(capped!, () => {})))
    .toContain("Scaling asks for 3 runners, but the pool’s operating maximum is 2.");

  for (const pool of [missing!, capped!]) {
    const open = mock((_pool: Pool) => {});
    (openButton(pool, open)!.props.onClick as () => void)();
    expect(open).toHaveBeenCalledWith(pool);
  }
});

test("clearing a stop on a pool without a scaling policy keeps its result in place", async () => {
  const settings = await (await poolRoutes(2)).settings();
  const cleared = { ...settings, scaling: null, override: null };
  const saved = <SaveStatus feedback={{ text: "Saved.", section: "override" }} section="override" pending={false} target={{ current: null }} />;
  const props = { current: cleared, save: async () => {}, message: () => {}, status: saved };
  const shown = renderToStaticMarkup(<Override {...props} reporting />);
  expect(shown).toContain(">Saved.</p>");
  expect(shown).not.toContain("Clear stop override");
  expect(renderToStaticMarkup(<Override {...props} reporting={false} />)).toBe("");
});

test("scaling profiles replace mode-specific drafts, respect capacity and keep advanced edits", () => {
  const current = {
    effectiveOperatingMaximum: 3, scaling: fixedPolicy(5),
    schedule: { timeZone: "UTC", weekdays: [1], startMinute: 540, endMinute: 960, openingTarget: 4 },
  };
  const edits = { mode: "fixed", fixedCount: "2", shutdownQuietMinutes: "0", runnerRefreshMinutes: "45" };
  const advanced = { shutdownQuietMinutes: "0", runnerRefreshMinutes: "45" };
  const queue = { ...advanced, mode: "queue", busyTarget: "3" };
  expect(scalingProfileDraft("economy", current, edits, 15)).toEqual({ ...queue, poolIdleMinutes: "2" });
  expect(scalingProfileDraft("balanced", current, edits, undefined)).toBe(edits);
  expect(scalingProfileDraft("balanced", current, edits, null)).toEqual({ ...queue, poolIdleMinutes: "10" });
  expect(scalingProfileDraft("balanced", current, edits, 15)).toEqual({ ...queue, poolIdleMinutes: "15" });
  const warm = scalingProfileDraft("performance", current, edits, null);
  expect(warm).toEqual({ ...advanced, mode: "activity", busyTarget: "3", idleMin: "1", poolIdleMinutes: "20" });
  expect(scalingProfileDraft("scheduled", current, warm, null)).toEqual({ ...advanced, mode: "fixed", fixedCount: "3" });
  expect(scalingProfileDraft("scheduled", { ...current, schedule: null }, warm, null)).toBe(warm);
  expect(scalingProfileDraft("economy", { ...current, effectiveOperatingMaximum: 0 }, edits, null)).toBe(edits);
  const scheduled = scalingProfileDraft("scheduled", { ...current, effectiveOperatingMaximum: 8 }, {}, null);
  expect(policyFromFields({ ...scalingFields(current.scaling), ...scheduled })).toEqual({ value: fixedPolicy(4) });
});

test("profile preview distinguishes the fixed draft from scheduled capacity and waits for activity", async () => {
  const current = {
    ...await (await poolRoutes(5)).settings(), scaling: fixedPolicy(1),
    schedule: { timeZone: "UTC", weekdays: [1], startMinute: 540, endMinute: 960, openingTarget: 4 },
  };
  const form = renderToStaticMarkup(<Scaling current={current} draft={{ fixedCount: "2" }} setDraft={() => {}} conflicting={null}
    reapply={() => {}} enabled save={async () => {}} message={() => {}} status={null} />);
  expect(form).toContain("Fixed draft without schedule · 2");
  expect(form).toContain("During scheduled hours · 4");
  expect(form).toMatch(/<button[^>]*disabled[^>]*>Balanced<\/button>/);
  expect(form).not.toContain("Balanced · 10 min");
});

test("Queue settings save without a hidden warm minimum and round trip through the manager", async () => {
  const pool = await poolRoutes(3);
  const policy = policyFromFields({ mode: "queue", idleMin: "", fixedCount: "", busyTarget: "3",
    poolIdleMinutes: "5", shutdownQuietMinutes: "0", runnerRefreshMinutes: "" });
  if ("error" in policy) throw new Error(policy.error);
  expect((await pool.save("scaling-policy", { revision: (await pool.settings()).policyRevision, policy: policy.value })).status).toBe(200);
  const current = await pool.settings();
  expect(current.scaling).toEqual({ mode: "queue", busyTarget: 3, poolIdleMinutes: 5, shutdownQuietMinutes: 0, runnerRefreshMinutes: null });
  const form = renderToStaticMarkup(<Scaling current={current} draft={{}} setDraft={() => {}} conflicting={null}
    reapply={() => {}} enabled save={async () => {}} message={() => {}} status={null} />);
  expect(form).toContain("advanced queue metrics");
  expect(form).not.toMatch(/name="(fixedCount|idleMin)"/);
});

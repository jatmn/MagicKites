import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { GitHubGrants } from "../manager/auth/grants.ts";
import { createFleetRoutes } from "../manager/fleet/routes.ts";
import { createPolicyRoutes } from "../manager/server/policies.ts";
import { createPool } from "../../packages/control/store/operations.ts";
import { SqliteControlStore } from "../../packages/control/store/sqlite.ts";
import type { FleetResponse } from "./fleet-model.ts";
import { PoolsPanel, poweredOnMessage } from "./fleet-view.tsx";
import { Override, refusal, SaveStatus, Scaling } from "./pool-settings.tsx";
import type { SettingsView } from "./settings-model.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

async function policyRoutes(adminCeiling: number) {
  const directory = mkdtempSync(join(tmpdir(), "pool-settings-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteControlStore(join(directory, "store.sqlite"));
  cleanup.push(() => store.close());
  store.applyMigrations(store.claimLease("pool-settings-test", 60_000)!);
  await createPool(store, {
    poolId: "pool-a", orgSlug: "org", clusterId: "cluster", queueId: "queue", queueKey: "ci-linux", region: "DE",
    registryId: "1", namePattern: "ci-%02d", encryptedAgentToken: new Uint8Array([1]), desiredVersion: "0.2.0",
    image: { namespace: "jatmn", name: "runner", digest: `sha256:${"b".repeat(64)}` }, adminCeiling,
    actorId: "1234", now: Date.now(), namePrefix: "ci-",
  });
  const route = createPolicyRoutes({
    readPrincipal: async () => ({ githubUserId: 1234, login: "admin", role: "admin" }),
    grants: new GitHubGrants("1234:admin:*"), store,
  });
  return (path: string, body?: unknown) => route(new Request(`https://example.invalid/v1/pools/pool-a/${path}`, body === undefined
    ? undefined : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
}

test("a refused scaling save names the field and limit next to Save policy", async () => {
  const send = await policyRoutes(2);
  const { settings } = await (await send("settings")).json() as { settings: SettingsView };
  const refused = await send("scaling-policy", {
    revision: settings.policyRevision,
    policy: { mode: "fixed", fixedCount: 3, shutdownQuietMinutes: 10, runnerRefreshMinutes: null },
  });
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

  const limit = await send("operating-limit", { revision: settings.policyRevision, operatingMaximum: 5 });
  expect((await refusal(limit, "operating-limit")).text).toBe("Operating maximum: Enter a whole number between 0 and 2.");
});

test("a pool with no scaling policy says so when turned on and offers its settings", async () => {
  const route = createFleetRoutes({
    authorize: async () => ({ githubUserId: 1, pools: "*" }),
    readTargetLimit: async () => null,
    readPools: async () => [{
      id: "pool", revision: 0, name: "Pool", queue: "queue", region: "region", inFlight: 0, lastObservedAt: null,
      queueAgents: [], current: { runners: [] }, control: { policyNotice: { at: 0, issues: ["missing-scaling-policy"] } },
    }],
  });
  const { pools: [pool] } = await (await route(new Request("https://example.invalid/v1/fleet"))).json() as FleetResponse;
  expect(poweredOnMessage("missing")).toBe("Pool turned on. No scaling policy is saved, so no runners will start.");
  expect(poweredOnMessage("saved")).toBe("Pool turned on. Saved settings apply.");
  expect(poweredOnMessage(undefined)).toBe("Pool turned on.");

  const power = { changes: new Map(), gates: undefined, allowed: () => false, change: () => {} };
  const card = (settings?: () => void) => renderToStaticMarkup(<PoolsPanel pool={pool!} status=""
    actions={{ deleting: new Set(), power, settings }} />);
  expect(card(() => {})).toMatch(/Automatic scaling is paused because no scaling policy is saved\.<\/p><button[^>]*>Open Settings</);
  expect(card()).not.toContain("Open Settings");
});

test("clearing a stop on a pool without a scaling policy keeps its result in place", async () => {
  const send = await policyRoutes(2);
  const { settings } = await (await send("settings")).json() as { settings: SettingsView };
  const cleared = { ...settings, scaling: null, override: null };
  const saved = <SaveStatus feedback={{ text: "Saved.", section: "override" }} section="override" pending={false} target={{ current: null }} />;
  const props = { current: cleared, save: async () => {}, message: () => {}, status: saved };
  const shown = renderToStaticMarkup(<Override {...props} reporting />);
  expect(shown).toContain(">Saved.</p>");
  expect(shown).not.toContain("Clear stop override");
  expect(renderToStaticMarkup(<Override {...props} reporting={false} />)).toBe("");
});

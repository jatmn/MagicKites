import { afterEach, expect, test } from "bun:test";
import { send, resetActionNotifications } from "./settings.ts";
import { clearToasts, getToastSnapshot } from "./ui/toast.tsx";

const originalFetch = globalThis.fetch;
const editor = {
  csrfToken: "synthetic",
  capabilities: { pool: [], installation: [] },
};
const release = "/v1/pools/linux/release";
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearToasts();
});

async function write(status: number, body: unknown, path = release) {
  globalThis.fetch = Object.assign(
    async () => Response.json(body, { status }),
    originalFetch,
  );
  const response = await send(path, editor, "PUT", {});
  expect(await response.json()).toEqual(body);
  return getToastSnapshot();
}

const refusals = [
  [
    409,
    "upgrade-smoke-not-configured",
    /BK_BUNNY_UPGRADE_SMOKE_PIPELINE.*zero/,
  ],
  [409, "upgrade-smoke-cluster-mismatch", /different Buildkite cluster/],
  [409, "release-not-pullable", /image pin.*registry.*repository/],
  [409, "unrecognized-policy", /unrecognized policy/],
  [409, "revision-conflict", /settings.*changed|changed.*settings/],
  [409, "runner-inventory-changed", /runners changed/],
  [503, "upgrade-smoke-pipeline-unavailable", /verify.*smoke pipeline/i],
  [503, "releases-unavailable", /try again/i],
] as const;
for (const [status, error, message] of refusals) {
  test(`release ${error} shows a specific critical toast without consuming the response`, async () => {
    const items = await write(status, { error });
    expect(items).toHaveLength(1);
    expect(items[0]?.tone).toBe("critical");
    expect(items[0]?.title).toContain("pool linux");
    expect(items[0]?.description).toMatch(message);
  });
}

test("a conflict does not instruct users to refresh an already reloading form", async () => {
  const items = await write(
    409,
    { error: "revision-conflict" },
    "/v1/pools/linux/settings",
  );
  expect(items[0]?.description).toContain("conflicts");
  expect(items[0]?.description).not.toMatch(/refresh/i);
});

test("an unchanged version is informational", async () => {
  const items = await write(409, { error: "unchanged" });
  expect(items).toMatchObject([{ tone: "info" }]);
  expect(items[0]?.title).toContain("pool linux");
  expect(items[0]?.description).toContain("already");
});

test("action toasts preserve errors and skip successes and confirmation prompts", async () => {
  expect(await write(200, { saved: true })).toHaveLength(0);
  expect(await write(401, {}, "/auth/logout")).toHaveLength(0);
  expect(
    await write(409, { requiresFallback: true }, "/v1/jobs/reorder"),
  ).toHaveLength(0);
  expect(
    await write(
      400,
      { message: "Choose a smaller limit." },
      "/v1/policies/fleet",
    ),
  ).toMatchObject([
    { tone: "critical", description: "Choose a smaller limit." },
  ]);
});

test("a failed write cannot surface in a later session", async () => {
  await write(409, { error: "upgrade-smoke-not-configured" });
  const pending = write(409, { error: "revision-conflict" });
  resetActionNotifications();
  expect(await pending).toHaveLength(0);
});

test("network failures are unconfirmed and non-JSON errors never expose raw content", async () => {
  const reason = "private proxy detail";
  globalThis.fetch = Object.assign(
    async () => new Response(reason, { status: 503 }),
    originalFetch,
  );
  expect(await (await send(release, editor, "PUT")).text()).toBe(reason);
  expect(getToastSnapshot()).toMatchObject([{ tone: "critical" }]);
  expect(JSON.stringify(getToastSnapshot())).not.toContain(reason);
  clearToasts();
  globalThis.fetch = Object.assign(async () => {
    throw new Error(reason);
  }, originalFetch);
  await expect(send(release, editor, "PUT")).rejects.toThrow(reason);
  expect(getToastSnapshot()).toMatchObject([
    { tone: "critical", title: "Version change not confirmed for pool linux" },
  ]);
  expect(JSON.stringify(getToastSnapshot())).not.toContain(reason);
});

import { afterEach, expect, test } from "bun:test";
import type { AuthenticatedPrincipal } from "../auth/github.ts";
import { GitHubGrants } from "../auth/grants.ts";
import {
  defaultPodResourceCeiling,
  minimumPodResourceCeiling,
} from "../../../packages/control/store/runner-resources.ts";
import { SqliteControlStore } from "../../../packages/control/store/sqlite.ts";
import { createRunnerSizeRoutes } from "./runner-sizes.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

const grants = new GitHubGrants("1:admin:*,2:manager:*,3:read-only:*");
const users = {
  admin: { githubUserId: 1, login: "admin", role: "admin" },
  manager: { githubUserId: 2, login: "manager", role: "manager" },
  viewer: { githubUserId: 3, login: "viewer", role: "read-only" },
  stranger: { githubUserId: 4, login: "stranger", role: "read-only" },
} satisfies Record<string, AuthenticatedPrincipal>;
const builder = { name: "Builder", cpuMillis: 3_000, memoryMiB: 6_144 };

function routes(ceiling = defaultPodResourceCeiling) {
  const store = new SqliteControlStore(":memory:", () => 1_000);
  cleanup.push(() => store.close());
  const lease = store.claimLease("leader", 60_000);
  if (!lease) throw new Error("lease not claimed");
  expect(store.applyMigrations(lease)).toBe(true);
  let user: AuthenticatedPrincipal | null = users.admin;
  const route = createRunnerSizeRoutes({
    readPrincipal: async () => user,
    grants,
    store,
    readPodCeiling: async () => ceiling,
  });
  return {
    as(name: keyof typeof users | null) {
      user = name === null ? null : users[name];
    },
    get: () =>
      route(new Request("https://example.org/v1/settings/runner-sizes")),
    put: (body: unknown) =>
      route(
        new Request("https://example.org/v1/settings/runner-sizes", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      ),
  };
}

async function readAs(
  api: ReturnType<typeof routes>,
  name: keyof typeof users,
) {
  api.as(name);
  const response = await api.get();
  return { status: response.status, body: await response.json() };
}

async function putAs(
  api: ReturnType<typeof routes>,
  name: keyof typeof users,
  body: unknown,
) {
  api.as(name);
  const response = await api.put(body);
  return { status: response.status, body: await response.json() };
}

test("every granted role reads runner sizes with the per-runner limit", async () => {
  const api = routes();
  const empty = {
    status: 200,
    body: {
      revision: 0,
      namedSizes: [],
      hiddenPresets: [],
      podCeiling: defaultPodResourceCeiling,
    },
  };
  expect(await readAs(api, "admin")).toEqual(empty);
  expect(await readAs(api, "manager")).toEqual(empty);
  expect(await readAs(api, "viewer")).toEqual(empty);
  api.as("stranger");
  expect((await api.get()).status).toBe(401);
  api.as(null);
  expect((await api.get()).status).toBe(401);
});

test("only create-pool holders save runner sizes, and saves persist", async () => {
  const api = routes();
  const body = { revision: 0, namedSizes: [builder], hiddenPresets: ["xl"] };
  const forbidden = { status: 403, body: { error: "forbidden" } };
  expect(await putAs(api, "manager", body)).toEqual(forbidden);
  expect(await putAs(api, "viewer", body)).toEqual(forbidden);
  api.as("admin");
  const saved = await api.put(body);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    revision: 1,
    namedSizes: [builder],
    hiddenPresets: ["xl"],
  });
  api.as("viewer");
  expect(await (await api.get()).json()).toMatchObject({
    revision: 1,
    namedSizes: [builder],
    hiddenPresets: ["xl"],
  });

  // Edit, then delete, the named size.
  api.as("admin");
  const edited = await api.put({
    revision: 1,
    namedSizes: [{ ...builder, name: "Builder XL", memoryMiB: 12_288 }],
    hiddenPresets: [],
  });
  expect(await edited.json()).toMatchObject({
    revision: 2,
    namedSizes: [{ name: "Builder XL", cpuMillis: 3_000, memoryMiB: 12_288 }],
    hiddenPresets: [],
  });
  const removed = await api.put({
    revision: 2,
    namedSizes: [],
    hiddenPresets: [],
  });
  expect(await removed.json()).toMatchObject({ revision: 3, namedSizes: [] });

  const stale = await api.put({ ...body, revision: 1 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    error: "revision-conflict",
    revision: 3,
    namedSizes: [],
  });
});

test("saves are validated against the per-runner limit and keep a selectable size", async () => {
  const api = routes(minimumPodResourceCeiling);
  const tooBig = await api.put({ revision: 0, namedSizes: [builder] });
  expect(tooBig.status).toBe(422);
  expect(await tooBig.json()).toEqual({
    error: "invalid-field",
    field: "namedSizes.0.cpuMillis",
    message: "Enter CPU in increments of 0.001 cores, up to 1 core.",
  });
  const hideAll = await api.put({
    revision: 0,
    hiddenPresets: ["slim", "compact", "standard", "large", "xl"],
  });
  expect(hideAll.status).toBe(422);
  expect(await hideAll.json()).toMatchObject({ field: "hiddenPresets" });
  expect((await api.put({ namedSizes: [] })).status).toBe(400);
  const small = { name: "Small", cpuMillis: 1_000, memoryMiB: 4_096 };
  const saved = await api.put({
    revision: 0,
    namedSizes: [small],
    hiddenPresets: ["slim", "compact", "standard", "large", "xl"],
  });
  expect(saved.status).toBe(200);
  expect(await (await api.get()).json()).toMatchObject({
    revision: 1,
    namedSizes: [small],
  });
});

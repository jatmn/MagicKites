import { expect, test } from "bun:test";
import { runManagedPreflight } from "./managed-preflight.ts";

const cluster = "00000000-0000-4000-8000-000000000001";
const queue = "00000000-0000-4000-8000-000000000002";
const connection = "00000000-0000-4000-8000-000000000003";
const digest = "sha256:" + "a".repeat(64);
const environment = {
  PUBLIC_URL: "https://manager.example.test",
  GITHUB_CLIENT_ID: "fixture-client",
  GITHUB_CLIENT_SECRET: "fixture-oauth-secret",
  SESSION_KEY: Buffer.alloc(32, 1).toString("base64url"),
  SECRETS_KEY: Buffer.alloc(32, 2).toString("base64url"),
  BK_BUNNY_GRANTS: "1234:admin:*",
  BUNNY_API_KEY: "fixture-bunny-key",
  BUNNY_DATABASE_URL: "libsql://database.example.test",
  BUNNY_DATABASE_AUTH_TOKEN: "fixture-database-token",
  BUILDKITE_API_TOKEN: "fixture-buildkite-token",
  BUILDKITE_ORG: "example-org",
  BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN: "fixture-preflight-token",
  BK_BUNNY_WRITES: "off",
};
const args = [
  "--cluster",
  cluster,
  "--queue",
  "ci-linux",
  "--region",
  "DE",
  "--registry",
  "1234",
  "--manager-image",
  "ci/manager:0.1.0-pilot.1",
  "--runner-image",
  "ci/runner:0.1.0-pilot.1",
  "--private-github",
  "owner/pilot",
];
const org = "/v2/organizations/example-org";
const queues = `${org}/clusters/${cluster}/queues`;
const connections = `${org}/repository_connections`;
const providerDetail = "fixture-raw-secret-body";

function fakeProvider(overrides: Record<string, unknown | Response> = {}) {
  const calls: {
    url: URL;
    method?: string;
    auth: string | null;
    body?: string;
    redirect?: string;
  }[] = [];
  const bodies: Record<string, unknown> = {
    "/v2/access-token": { scopes: ["read_agents", "read_clusters", "graphql"] },
    [queues]: [{ id: queue, key: "ci-linux" }],
    [`${queues}/${queue}`]: {
      id: queue,
      key: "ci-linux",
      graphql_id: "queue-graphql-id",
    },
    "/v1": {
      data: {
        node: {
          id: "queue-graphql-id",
          uuid: queue,
          key: "ci-linux",
          hosted: false,
          dispatchPaused: false,
          useGithubAppToken: true,
        },
      },
    },
    [connections]: [
      {
        id: connection,
        type: "github_code_access_app",
        display_name: "GitHub (owner)",
      },
    ],
    [`${connections}/${connection}/repositories`]: [
      { full_name: "OWNER/Pilot" },
    ],
    "/mc/apps": { items: [], meta: { totalItems: 0 } },
    "/mc/regions": {
      items: [{ id: "DE", name: "Germany", hasCapacity: true }],
      meta: { totalItems: 1 },
    },
    "/mc/registries/config-suggestions": { digest },
    "/v2/pipeline": {
      results: [
        {
          type: "ok",
          response: {
            type: "execute",
            result: {
              cols: [{ name: "ready", decltype: null }],
              rows: [[{ type: "integer", value: "1" }]],
              affected_row_count: 0,
              last_insert_rowid: null,
            },
          },
        },
      ],
    },
    ...overrides,
  };
  const request: typeof fetch = Object.assign(
    async (value: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(value));
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        ...(init?.method !== undefined ? { method: init.method } : {}),
        ...(init?.body !== undefined && init.body !== null
          ? { body: init.body.toString() }
          : {}),
        ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
        auth: headers.get("Authorization") ?? headers.get("AccessKey"),
      });
      if (!Object.hasOwn(bodies, url.pathname))
        throw new Error("Unexpected fixture path");
      const result = bodies[url.pathname];
      return result instanceof Response ? result : Response.json(result);
    },
    { preconnect: fetch.preconnect },
  );
  return { request, calls };
}

async function run(
  fake: ReturnType<typeof fakeProvider>,
  env = environment,
  options = args,
) {
  const lines: string[] = [];
  const code = await runManagedPreflight(
    options,
    env,
    (line) => lines.push(line),
    fake.request,
  );
  const output = lines.join("\n");
  for (const value of [
    environment.GITHUB_CLIENT_SECRET,
    environment.SESSION_KEY,
    environment.SECRETS_KEY,
    environment.BUNNY_API_KEY,
    environment.BUNNY_DATABASE_AUTH_TOKEN,
    environment.BUILDKITE_API_TOKEN,
    environment.BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN,
    providerDetail,
  ]) {
    expect(output).not.toContain(value);
  }
  return { code, output };
}

test("GitHub-only preflight checks Bunny without Buildkite options or requests", async () => {
  const direct = {
    ...environment,
    BUILDKITE_API_TOKEN: "",
    BUILDKITE_ORG: "",
    BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN: "",
  };
  const options = args.slice(4, -2);
  const fake = fakeProvider();
  expect((await run(fake, direct, args)).code).toBe(64);
  expect((await run(fake, environment, options)).code).toBe(64);
  expect(fake.calls).toHaveLength(0);
  const result = await run(fake, direct, options);
  expect(result.code).toBe(0);
  expect(result.output).not.toContain("Buildkite");
  expect(fake.calls.map(({ url }) => url.pathname).sort()).toEqual(
    [
      "/mc/apps",
      "/mc/regions",
      "/mc/registries/config-suggestions",
      "/mc/registries/config-suggestions",
      "/v2/pipeline",
    ].sort(),
  );
});

test("verifies managed setup through the actual read clients without provisioning anything", async () => {
  const fake = fakeProvider();
  const { code, output } = await run(fake);
  expect(code).toBe(0);
  expect(output).toContain(
    "PASS A full-access Buildkite GitHub connection can see the pilot repository.",
  );
  expect(output).toContain("GitHub App token checkout is enabled");
  expect(output).toContain("PASS Bunny Database accepted a read");
  expect(output).toContain(
    "PASS Bunny key can read the complete app inventory",
  );
  expect(output).toContain(`PASS Manager image resolves to ${digest}`);
  expect(output).toContain(`PASS Runner image resolves to ${digest}`);
  expect(output).toContain("MANUAL Confirm the database token is Full Access");
  expect(output).not.toContain("FAIL");
  expect(fake.calls.map(({ url }) => url.pathname).sort()).toEqual(
    [
      "/v2/access-token",
      queues,
      `${queues}/${queue}`,
      "/v1",
      connections,
      `${connections}/${connection}/repositories`,
      "/mc/apps",
      "/mc/regions",
      "/mc/registries/config-suggestions",
      "/mc/registries/config-suggestions",
      "/v2/pipeline",
    ].sort(),
  );
  for (const call of fake.calls) {
    expect(call.redirect).toBe("error");
    if (call.url.pathname.startsWith(connections)) {
      expect(call.auth).toBe(
        "Bearer " + environment.BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN,
      );
    } else if (
      ["api.buildkite.com", "graphql.buildkite.com"].includes(call.url.hostname)
    ) {
      expect(call.auth).toBe("Bearer " + environment.BUILDKITE_API_TOKEN);
    } else if (call.url.hostname === "api.bunny.net") {
      expect(call.auth).toBe(environment.BUNNY_API_KEY);
    } else if (call.url.hostname === "database.example.test") {
      expect(call.auth).toBe("Bearer " + environment.BUNNY_DATABASE_AUTH_TOKEN);
    } else {
      throw new Error("Unexpected fixture host");
    }
    if (call.method !== "GET") {
      expect(call.method).toBe("POST");
      expect([
        "/v1",
        "/mc/registries/config-suggestions",
        "/v2/pipeline",
      ]).toContain(call.url.pathname);
    }
  }
  const images = fake.calls.filter(({ url }) =>
    url.pathname.endsWith("/config-suggestions"),
  );
  expect(images.map(({ body }) => JSON.parse(body!))).toEqual([
    {
      registryId: "1234",
      imageNamespace: "ci",
      imageName: "manager",
      tag: "0.1.0-pilot.1",
    },
    {
      registryId: "1234",
      imageNamespace: "ci",
      imageName: "runner",
      tag: "0.1.0-pilot.1",
    },
  ]);
  const graph = fake.calls.find(({ url }) => url.pathname === "/v1")!;
  expect(JSON.parse(graph.body!).variables).toEqual({ id: "queue-graphql-id" });
  const repository = fake.calls.find(({ url }) =>
    url.pathname.endsWith("/repositories"),
  )!;
  expect(repository.url.searchParams.get("repository")).toBe("owner/pilot");
  const database = fake.calls.find(
    ({ url }) => url.pathname === "/v2/pipeline",
  )!;
  expect(
    JSON.parse(database.body!).requests.map(
      (request: { type: string; stmt?: { sql: string } }) => [
        request.type,
        request.stmt?.sql,
      ],
    ),
  ).toEqual([
    ["execute", "SELECT 1 AS ready"],
    ["close", undefined],
  ]);
});

test("checks write_clusters only when the operator plans dashboard agent token generation", async () => {
  const generate = [...args, "--generate-agent-token"];
  const missing = await run(fakeProvider(), environment, generate);
  expect(missing.code).toBe(1);
  expect(missing.output).toContain("Buildkite API token lacks write_clusters");
  expect(missing.output).toContain("manually created queue-scoped agent token");
  const allowed = fakeProvider({
    "/v2/access-token": {
      scopes: ["read_agents", "read_clusters", "graphql", "write_clusters"],
    },
  });
  const result = await run(allowed, environment, generate);
  expect(result.code).toBe(0);
  expect(result.output).toContain(
    "PASS Buildkite API token has write_clusters",
  );
  expect(result.output).toContain(
    "MANUAL Confirm the token owner can manage agent tokens",
  );
  expect(
    allowed.calls.some(({ url }) => url.pathname.endsWith("/tokens")),
  ).toBe(false);
  expect((await run(fakeProvider())).code).toBe(0);
});

test("blocks a limited-only organization and a code-access App that cannot see the selected repo", async () => {
  const limited = fakeProvider({
    [connections]: [{ id: connection, type: "github_restricted_app" }],
  });
  expect(await run(limited)).toMatchObject({
    code: 1,
    output: expect.stringContaining(
      "GitHub (Limited Access) cannot supply checkout credentials",
    ),
  });
  expect(
    limited.calls.some(({ url }) => url.pathname.endsWith("/repositories")),
  ).toBe(false);

  expect(
    await run(
      fakeProvider({ [`${connections}/${connection}/repositories`]: [] }),
    ),
  ).toMatchObject({
    code: 1,
    output: expect.stringContaining(
      "The full-access connections did not list the pilot repository",
    ),
  });
});

test("offers concrete manual checks for reads the intended scoped credentials cannot perform", async () => {
  const forbidden = () => new Response(providerDetail, { status: 403 });
  const fake = fakeProvider({
    [connections]: forbidden(),
    "/mc/regions": new Response(providerDetail, { status: 401 }),
    "/mc/registries/config-suggestions": forbidden(),
  });
  const { code, output } = await run(fake, {
    ...environment,
    BUILDKITE_PREFLIGHT_REPOSITORY_TOKEN: "",
  });
  expect(code).toBe(0);
  expect(output).toContain(
    "MANUAL The token cannot read Buildkite repository connections",
  );
  expect(output).toContain("Settings → Repository Providers");
  expect(output).toContain("MANUAL The scoped Bunny key cannot list regions");
  expect(output).toContain("MANUAL Manager image");
  expect(output).toContain("MANUAL Runner image");
  expect(fake.calls.find(({ url }) => url.pathname === connections)?.auth).toBe(
    "Bearer " + environment.BUILDKITE_API_TOKEN,
  );
  expect(output).not.toContain("PASS A full-access");
});

test("reports specific remedies for checkout disabled, missing scope and database access denied", async () => {
  const fake = fakeProvider({
    "/v1": {
      data: {
        node: {
          id: "queue-graphql-id",
          uuid: queue,
          key: "ci-linux",
          hosted: false,
          dispatchPaused: false,
          useGithubAppToken: false,
        },
      },
    },
    "/v2/access-token": { scopes: ["read_clusters", "graphql"] },
    "/v2/pipeline": new Response(providerDetail, { status: 401 }),
  });
  const { code, output } = await run(fake);
  expect(code).toBe(1);
  expect(output).toContain("Buildkite queue has GitHub App checkout off");
  expect(output).toContain("Buildkite API token lacks read_agents");
  expect(output).toContain("Check its URL, token, and network access");
});

test("rejects a stale queue identity and leaves private checkout unverified when it was omitted", async () => {
  const fake = fakeProvider({
    "/v1": {
      data: {
        node: {
          id: "queue-graphql-id",
          uuid: cluster,
          key: "ci-linux",
          hosted: false,
          dispatchPaused: false,
          useGithubAppToken: true,
        },
      },
    },
  });
  const { code, output } = await run(fake, environment, args.slice(0, -2));
  expect(code).toBe(1);
  expect(output).toContain("Could not verify the Buildkite queue");
  expect(output).toContain("rerun with --private-github owner/repo");
  expect(
    fake.calls.some(({ url }) => url.pathname.startsWith(connections)),
  ).toBe(false);
});

test("stops before any requests if the planned manager environment cannot boot or grant Setup access", async () => {
  const fake = fakeProvider();
  expect(
    await run(fake, { ...environment, SECRETS_KEY: "shared-short-key" }),
  ).toMatchObject({
    code: 64,
    output: expect.stringContaining(
      "invalid environment variables: SECRETS_KEY",
    ),
  });
  expect(
    await run(fake, { ...environment, BK_BUNNY_GRANTS: "1234:admin:pool-a" }),
  ).toMatchObject({
    code: 64,
    output: expect.stringContaining("FAIL Manager grants"),
  });
  expect(fake.calls).toEqual([]);
});

test("emits machine-readable JSON diagnostics with --json for passing, failing, and invalid runs", async () => {
  const passed = await run(fakeProvider(), environment, [...args, "--json"]);
  expect(passed.code).toBe(0);
  const okPayload = JSON.parse(passed.output);
  expect(okPayload).toMatchObject({
    ok: true,
    exitCode: 0,
    summary: { pass: 9, fail: 0, manual: 3 },
  });
  expect(okPayload.checks.map(({ name }: { name: string }) => name)).toEqual([
    "environment",
    "buildkite-token-scopes",
    "buildkite-queue",
    "github-repository",
    "bunny-apps",
    "bunny-region",
    "manager-image",
    "runner-image",
    "bunny-database",
    "oauth-and-database-token",
    "pipeline-github-connection",
    "pipeline-target",
  ]);

  const failed = await run(
    fakeProvider({
      "/v2/access-token": { scopes: ["read_clusters", "graphql"] },
    }),
    environment,
    [...args, "--json"],
  );
  expect(failed.code).toBe(1);
  const failPayload = JSON.parse(failed.output);
  expect(failPayload).toMatchObject({
    ok: false,
    exitCode: 1,
    summary: { pass: 8, fail: 1, manual: 3 },
  });
  expect(
    failPayload.checks.find(
      ({ name }: { name: string }) => name === "buildkite-token-scopes",
    ),
  ).toMatchObject({
    status: "FAIL",
    detail: expect.stringContaining("lacks read_agents"),
  });

  const badOptions = await run(fakeProvider(), environment, [
    "--json",
    "--cluster",
    "not-a-uuid",
  ]);
  expect(badOptions.code).toBe(64);
  expect(JSON.parse(badOptions.output)).toMatchObject({
    ok: false,
    exitCode: 64,
    summary: { pass: 0, fail: 1, manual: 0 },
    checks: [{ name: "options", status: "FAIL" }],
  });

  const badEnv = await run(
    fakeProvider(),
    { ...environment, SECRETS_KEY: "short" },
    [...args, "--json"],
  );
  expect(badEnv.code).toBe(64);
  expect(JSON.parse(badEnv.output)).toMatchObject({
    ok: false,
    exitCode: 64,
    summary: { pass: 0, fail: 1, manual: 0 },
    checks: [{ name: "environment", status: "FAIL" }],
  });
});

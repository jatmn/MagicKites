import { afterEach, expect, test } from "bun:test";
import {
  BuildkiteWriteClient,
  MAX_PAUSE_TIMEOUT_MINUTES,
} from "./buildkite.ts";
import {
  allContainersMatchDigests,
  BunnyWriteClient,
  type RunnerAppRequest,
} from "./bunny.ts";
import { ProviderWriteError, type ProviderFetch } from "./http.ts";

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
}

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

function fixture(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const text = await request.text();
      const entry = {
        method: request.method,
        url: request.headers.get("X-Original-Url")!,
        headers: request.headers,
        body: text ? JSON.parse(text) : undefined,
      };
      seen.push(entry);
      return respond(entry);
    },
  });
  const local = server;
  // Send the fixed provider URL to the local fixture and keep the original for assertions.
  const fetch: ProviderFetch = (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("X-Original-Url", url.href);
    return globalThis.fetch(new URL(url.pathname + url.search, local.url), {
      ...init,
      headers,
    });
  };
  return { seen, fetch };
}

const digest = `sha256:${"a".repeat(64)}`;
const runner: RunnerAppRequest = {
  name: "ci-linux-03",
  region: "DE",
  registryId: "4821",
  image: {
    namespace: "jatmn",
    name: "buildkite-magic-containers",
    tag: "0.2.0",
    digest,
  },
  environment: {
    BUILDKITE_AGENT_TOKEN: "fixture-private-agent-token",
    BUILDKITE_AGENT_QUEUE: "ci-linux",
    BUILDKITE_AGENT_NAME: "ci-linux-03",
  },
  terminationGracePeriodSeconds: 60,
};

async function writeFailure(
  promise: Promise<unknown>,
): Promise<ProviderWriteError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProviderWriteError) return error;
    throw error;
  }
  throw new Error("Expected the write to fail");
}

test("creates one single-replica runner app with resource limits only in its environment", async () => {
  const { seen, fetch } = fixture(() =>
    Response.json({ id: "app-123" }, { status: 201 }),
  );
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  expect(
    await client.createRunnerApp({
      ...runner,
      environment: {
        ...runner.environment,
        BK_BUNNY_JOB_CPU_MILLIS: "1500",
        BK_BUNNY_JOB_MEMORY_MIB: "512",
      },
    }),
  ).toEqual({ id: "app-123" });
  expect(seen).toHaveLength(1);
  const [request] = seen;
  expect(request!.method).toBe("POST");
  expect(request!.url).toBe("https://api.bunny.net/mc/apps");
  expect(request!.headers.get("AccessKey")).toBe("fixture-access-key");
  expect(request!.body).toEqual({
    name: "ci-linux-03",
    runtimeType: "shared",
    autoScaling: { min: 1, max: 1 },
    regionSettings: {
      requiredRegionIds: ["DE"],
      allowedRegionIds: ["DE"],
      maxAllowedRegions: 1,
    },
    terminationGracePeriodSeconds: 60,
    deploy: true,
    containerTemplates: [
      {
        name: "runner",
        imageNamespace: "jatmn",
        imageName: "buildkite-magic-containers",
        imageTag: "0.2.0",
        imageDigest: digest,
        imageRegistryId: "4821",
        imagePullPolicy: "ifNotPresent",
        environmentVariables: [
          {
            name: "BUILDKITE_AGENT_TOKEN",
            value: "fixture-private-agent-token",
          },
          { name: "BUILDKITE_AGENT_QUEUE", value: "ci-linux" },
          { name: "BUILDKITE_AGENT_NAME", value: "ci-linux-03" },
          { name: "BK_BUNNY_JOB_CPU_MILLIS", value: "1500" },
          { name: "BK_BUNNY_JOB_MEMORY_MIB", value: "512" },
        ],
        endpoints: [],
        volumeMounts: [],
      },
    ],
    volumes: [],
  });
});

test("classifies creation failures without retrying or keeping provider text", async () => {
  let response = () =>
    Response.json(
      { title: "Application count limit is reached." },
      { status: 409 },
    );
  const { seen, fetch } = fixture(() => response());
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });

  const quota = await writeFailure(client.createRunnerApp(runner));
  expect(quota).toMatchObject({
    kind: "quota",
    status: 409,
    details: { uncertain: false },
  });
  expect(quota.message).toBe("Provider write failed (quota)");

  response = () =>
    Response.json(
      {
        title: "Invalid input.",
        errors: [
          {
            field: "containerTemplates[0].imageRegistryId",
            message: "Registry 4821 fixture-private-agent-token",
          },
          { field: "bad field\nwith newline", message: "ignored" },
        ],
      },
      { status: 400 },
    );
  const invalid = await writeFailure(client.createRunnerApp(runner));
  expect(invalid).toMatchObject({
    kind: "invalid-request",
    status: 400,
    details: {
      uncertain: false,
      fields: ["containerTemplates[0].imageRegistryId"],
    },
  });
  expect(JSON.stringify(invalid)).not.toContain("fixture-private-agent-token");

  response = () =>
    Response.json(
      { title: "Unexpected server error.", id: "app-partial" },
      { status: 500 },
    );
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "unavailable",
    status: 500,
    details: { uncertain: true, appId: "app-partial" },
  });

  response = () =>
    new Response(
      JSON.stringify({
        errors: [{ field: "name", message: "x".repeat(20_000) }],
      }),
      {
        status: 422,
        headers: { "Content-Type": "application/json" },
      },
    );
  // An oversized error body is dropped unread, so it can't rule out a partial save.
  expect((await writeFailure(client.createRunnerApp(runner))).details).toEqual({
    uncertain: true,
  });

  // A readable validation failure with no app ID stays certain.
  response = () =>
    Response.json(
      { errors: [{ field: "name", message: "too long" }] },
      { status: 422 },
    );
  expect((await writeFailure(client.createRunnerApp(runner))).details).toEqual({
    uncertain: false,
    fields: ["name"],
  });

  // So does an error that declares no JSON body.
  response = () =>
    new Response("Bad request", {
      status: 400,
      headers: { "Content-Type": "text/plain" },
    });
  expect((await writeFailure(client.createRunnerApp(runner))).details).toEqual({
    uncertain: false,
  });

  response = () => new Response("not json", { status: 201 });
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "invalid-response",
    details: { uncertain: true },
  });
  // One request per call, whatever the outcome.
  expect(seen).toHaveLength(7);
});

test("reports a lost connection as an uncertain write", async () => {
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch: async () => {
      throw new TypeError("socket closed");
    },
  });
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "unavailable",
    status: undefined,
    details: { uncertain: true },
  });
});

test("the write deadline covers stalled headers and response bodies", async () => {
  const silent = Promise.withResolvers<Response>();
  const { seen, fetch } = fixture(({ method, body }) => {
    if (method === "DELETE") return silent.promise;
    const status =
      (body as RunnerAppRequest).name === "ci-stalled-error" ? 422 : 201;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":"app-123"'));
      },
    });
    return new Response(stream, {
      status,
      headers: { "Content-Type": "application/json" },
    });
  });
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
    writeTimeoutMs: 50,
  });
  const startedAt = performance.now();
  try {
    const [headers, successBody, errorBody] = await Promise.all([
      writeFailure(client.deleteApp("app-123")),
      writeFailure(client.createRunnerApp(runner)),
      writeFailure(
        client.createRunnerApp({ ...runner, name: "ci-stalled-error" }),
      ),
    ]);
    expect(headers).toMatchObject({
      kind: "unavailable",
      status: undefined,
      details: { uncertain: true },
    });
    expect(successBody).toMatchObject({
      kind: "invalid-response",
      status: 201,
      details: { uncertain: true },
    });
    expect(errorBody).toMatchObject({
      kind: "invalid-request",
      status: 422,
      details: { uncertain: true },
    });
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(40);
    expect(seen).toHaveLength(3);
  } finally {
    silent.resolve(new Response(null, { status: 200 }));
  }
});

test.each([
  ["a floating image", { image: { ...runner.image, digest: "" } }],
  ["an uppercase repository", { image: { ...runner.image, name: "Runner" } }],
  ["a name with a dot", { name: "ci.linux" }],
  ["a numeric registry ID", { registryId: 4821 }],
  ["an invalid variable name", { environment: { "BAD-NAME": "x" } }],
  ["a zero grace period", { terminationGracePeriodSeconds: 0 }],
  [
    "a grace period above Bunny's 300 seconds",
    { terminationGracePeriodSeconds: 301 },
  ],
  [
    "a tag starting with a separator",
    { image: { ...runner.image, tag: "_x" } },
  ],
  ["a tag ending with a separator", { image: { ...runner.image, tag: "v1." } }],
  ["a tag with three separators", { image: { ...runner.image, tag: "a...b" } }],
])("rejects %s before sending anything", async (_label, change) => {
  const { seen, fetch } = fixture(() =>
    Response.json({ id: "never" }, { status: 201 }),
  );
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  const error = await writeFailure(
    client.createRunnerApp({ ...runner, ...change } as RunnerAppRequest),
  );
  expect(error).toMatchObject({
    kind: "invalid-request",
    details: { uncertain: false },
  });
  expect(error.message).toBe("Provider write failed (invalid-request)");
  expect(seen).toEqual([]);
});

test("accepts supported lowercase image names and tagged variants", async () => {
  const { seen, fetch } = fixture(() =>
    Response.json({ id: "app-1" }, { status: 201 }),
  );
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  for (const image of [
    { ...runner.image, name: "build__kite" },
    { ...runner.image, name: "build--kite", namespace: "team/ci" },
    { ...runner.image, tag: "0.2.0-rc__1" },
  ]) {
    expect(await client.createRunnerApp({ ...runner, image })).toEqual({
      id: "app-1",
    });
  }
  expect(seen).toHaveLength(3);
});

test("treats any response that may have saved an app as uncertain", async () => {
  let response = () =>
    Response.json(
      { title: "Unprocessable entity.", id: "app-partial" },
      { status: 422 },
    );
  const { fetch } = fixture(() => response());
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "invalid-request",
    status: 422,
    details: { uncertain: true, appId: "app-partial" },
  });

  for (const id of ["app.123", "a".repeat(129)]) {
    response = () => Response.json({ id }, { status: 422 });
    expect(
      (await writeFailure(client.createRunnerApp(runner))).details,
    ).toEqual({ uncertain: true });
  }

  response = () => Response.json({}, { status: 200 });
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "invalid-response",
    status: 200,
    details: { uncertain: true },
  });

  response = () => new Response(null, { status: 408 });
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "unavailable",
    status: 408,
    details: { uncertain: true },
  });

  response = () =>
    Response.json(
      { id: "app-1", padding: "x".repeat(70_000) },
      { status: 201 },
    );
  expect(await writeFailure(client.createRunnerApp(runner))).toMatchObject({
    kind: "invalid-response",
    status: 201,
    details: { uncertain: true },
  });
});

test("never follows a redirect with the access key", async () => {
  let redirected = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => (redirected++, new Response(null, { status: 204 })),
  });
  try {
    const { fetch } = fixture(
      () =>
        new Response(null, {
          status: 307,
          headers: { Location: `${other.url}apps` },
        }),
    );
    const client = new BunnyWriteClient({
      accessKey: "fixture-access-key",
      fetch,
    });
    expect(await writeFailure(client.deleteApp("app-123"))).toMatchObject({
      details: { uncertain: true },
    });
    expect(redirected).toBe(0);
  } finally {
    await other.stop(true);
  }
});

test("deletes one app by ID and reports an app that is already gone", async () => {
  let status = 200;
  const { seen, fetch } = fixture(() => new Response(null, { status }));
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  await client.deleteApp("app-123");
  expect(seen.map(({ method, url }) => [method, url])).toEqual([
    ["DELETE", "https://api.bunny.net/mc/apps/app-123"],
  ]);
  status = 404;
  expect(await writeFailure(client.deleteApp("app-123"))).toMatchObject({
    kind: "not-found",
    details: { uncertain: false },
  });
  expect(await writeFailure(client.deleteApp("../limits"))).toMatchObject({
    kind: "invalid-request",
  });
  expect(
    await writeFailure(client.deleteApp(undefined as unknown as string)),
  ).toMatchObject({
    kind: "invalid-request",
    status: undefined,
    details: { uncertain: false },
  });
  expect(seen).toHaveLength(2);
});

const agentId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("pauses and resumes one registration with a finite timeout", async () => {
  let status = 204;
  const { seen, fetch } = fixture(() => new Response(null, { status }));
  const client = new BuildkiteWriteClient({
    organization: "example-org",
    token: "fixture-token",
    fetch,
  });
  await client.pauseAgent(agentId, {
    note: "magickites operation op-1",
    timeoutInMinutes: 90,
  });
  await client.resumeAgent(agentId);
  expect(seen.map(({ method, url, body }) => [method, url, body])).toEqual([
    [
      "PUT",
      `https://api.buildkite.com/v2/organizations/example-org/agents/${agentId}/pause`,
      { note: "magickites operation op-1", timeout_in_minutes: 90 },
    ],
    [
      "PUT",
      `https://api.buildkite.com/v2/organizations/example-org/agents/${agentId}/resume`,
      undefined,
    ],
  ]);
  expect(seen[0]!.headers.get("Authorization")).toBe("Bearer fixture-token");

  status = 422;
  expect(
    await writeFailure(
      client.pauseAgent(agentId, { note: "op", timeoutInMinutes: 5 }),
    ),
  ).toMatchObject({
    kind: "conflict",
    status: 422,
    details: { uncertain: false },
  });
  status = 503;
  expect(await writeFailure(client.resumeAgent(agentId))).toMatchObject({
    kind: "unavailable",
    details: { uncertain: true },
  });
  expect(
    await writeFailure(client.resumeAgent([agentId] as unknown as string)),
  ).toMatchObject({
    kind: "invalid-request",
    status: undefined,
    details: { uncertain: false },
  });
  const expired = AbortSignal.abort();
  expect(
    await writeFailure(client.resumeAgent(agentId, expired)),
  ).toMatchObject({ details: { uncertain: false } });
  expect(
    await writeFailure(client.pauseAgent(agentId, { note: "test" }, expired)),
  ).toMatchObject({ details: { uncertain: false } });
  expect(seen).toHaveLength(4);
});

test("sends explicit MAX_PAUSE_TIMEOUT_MINUTES for sustained intake pause and omits timeout_in_minutes only when unset", async () => {
  const { seen, fetch } = fixture(() => new Response(null, { status: 204 }));
  const client = new BuildkiteWriteClient({
    organization: "example-org",
    token: "fixture-token",
    fetch,
  });
  await client.pauseAgent(agentId, {
    note: "magickites:intake-paused",
    timeoutInMinutes: MAX_PAUSE_TIMEOUT_MINUTES,
  });
  await client.pauseAgent(agentId, {
    note: "magickites:keep-existing-timeout",
  });
  expect(seen).toHaveLength(2);
  expect(seen[0]?.body).toEqual({
    note: "magickites:intake-paused",
    timeout_in_minutes: 10_080,
  });
  expect(seen[1]?.body).toEqual({ note: "magickites:keep-existing-timeout" });
});

test.each([
  [agentId, { note: "", timeoutInMinutes: 5 }],
  [agentId, { note: "op", timeoutInMinutes: 0 }],
  [agentId, { note: "op", timeoutInMinutes: 10_081 }],
  [agentId, { note: "line\nbreak", timeoutInMinutes: 5 }],
  ["not-a-uuid", { note: "op", timeoutInMinutes: 5 }],
])("rejects pause %s %o before sending anything", async (id, request) => {
  const { seen, fetch } = fixture(() => new Response(null, { status: 204 }));
  const client = new BuildkiteWriteClient({
    organization: "example-org",
    token: "fixture-token",
    fetch,
  });
  expect(await writeFailure(client.pauseAgent(id, request))).toMatchObject({
    kind: "invalid-request",
    details: { uncertain: false },
  });
  expect(seen).toEqual([]);
});

test("a write is sent once even when the provider drops a reused connection", async () => {
  let writes = 0;
  const raw = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        for (const line of data.toString().split("\r\n")) {
          if (line.startsWith("GET ")) {
            socket.write(
              "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
            );
          } else if (/^(PUT|DELETE) /.test(line)) {
            // Receive the write, then close without replying.
            writes++;
            socket.end();
          }
        }
      },
    },
  });
  try {
    const origin = `http://127.0.0.1:${raw.port}`;
    // Warm a pooled connection the write could otherwise reuse.
    await (await globalThis.fetch(origin)).text();
    const fetch: ProviderFetch = (url, init) =>
      globalThis.fetch(new URL(url.pathname, origin), init);
    const bunny = new BunnyWriteClient({
      accessKey: "fixture-access-key",
      fetch,
    });
    expect(await writeFailure(bunny.deleteApp("app-123"))).toMatchObject({
      details: { uncertain: true },
    });
    await (await globalThis.fetch(origin)).text();
    const buildkite = new BuildkiteWriteClient({
      organization: "example-org",
      token: "fixture-token",
      fetch,
    });
    expect(await writeFailure(buildkite.resumeAgent(agentId))).toMatchObject({
      details: { uncertain: true },
    });
    expect(writes).toBe(2);
  } finally {
    raw.stop(true);
  }
});

test("createRunnerApp adds extra containers and persistent volumes when configured and keeps single-container requests unchanged", async () => {
  const { seen, fetch } = fixture(() =>
    Response.json({ id: "app-multi" }, { status: 201 }),
  );
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  const pgDigest = `sha256:${"b".repeat(64)}`;

  expect(
    await client.createRunnerApp({
      ...runner,
      extraContainers: [
        {
          name: "postgres",
          registryId: "dockerhub",
          image: {
            namespace: "library",
            name: "postgres",
            tag: "16-alpine",
            digest: pgDigest,
          },
          environment: { POSTGRES_PASSWORD: "ci" },
          cpuMillis: 1_000,
          memoryMiB: 2_048,
          readinessProbe: {
            type: "tcp",
            port: 5432,
            initialDelaySeconds: 5,
            periodSeconds: 5,
          },
          volumeMounts: [
            { volumeName: "pgdata", mountPath: "/var/lib/postgresql/data" },
          ],
        },
      ],
      volumes: [
        { name: "cache", sizeGb: 20, runnerMountPath: "/var/lib/ci-cache" },
        { name: "pgdata", sizeGb: 10 },
      ],
    }),
  ).toEqual({ id: "app-multi" });

  expect(seen).toHaveLength(1);
  const body = seen[0]!.body as {
    containerTemplates: Array<Record<string, unknown>>;
    volumes: Array<Record<string, unknown>>;
  };
  expect(body.volumes).toEqual([
    { name: "cache", size: 20 },
    { name: "pgdata", size: 10 },
  ]);
  expect(body.containerTemplates).toHaveLength(2);
  expect(body.containerTemplates[0]).toMatchObject({
    name: "runner",
    volumeMounts: [{ name: "cache", mountPath: "/var/lib/ci-cache" }],
  });
  expect(body.containerTemplates[1]).toMatchObject({
    name: "postgres",
    imageNamespace: "library",
    imageName: "postgres",
    imageTag: "16-alpine",
    imageDigest: pgDigest,
    imageRegistryId: "dockerhub",
    environmentVariables: [{ name: "POSTGRES_PASSWORD", value: "ci" }],
    volumeMounts: [{ name: "pgdata", mountPath: "/var/lib/postgresql/data" }],
    probes: {
      readiness: {
        type: "tcp",
        port: 5432,
        initialDelaySeconds: 5,
        periodSeconds: 5,
      },
    },
  });

  // Rejects > 2 volumes, > 100 GB volume, reserved "runner" extra container name, or unreferenced volume mount.
  expect(
    await writeFailure(
      client.createRunnerApp({
        ...runner,
        volumes: [
          { name: "a", sizeGb: 1 },
          { name: "b", sizeGb: 1 },
          { name: "c", sizeGb: 1 },
        ],
      }),
    ),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });
  expect(
    await writeFailure(
      client.createRunnerApp({
        ...runner,
        volumes: [{ name: "big", sizeGb: 101 }],
      }),
    ),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });
  expect(
    await writeFailure(
      client.createRunnerApp({
        ...runner,
        extraContainers: [
          {
            name: "runner",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16",
              digest: pgDigest,
            },
          },
        ],
      }),
    ),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });
  expect(
    await writeFailure(
      client.createRunnerApp({
        ...runner,
        extraContainers: [
          {
            name: "postgres",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16",
              digest: pgDigest,
            },
            volumeMounts: [{ volumeName: "missing", mountPath: "/data" }],
          },
        ],
      }),
    ),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });
  expect(seen).toHaveLength(1);

  expect(
    allContainersMatchDigests(
      [
        { name: "runner", imageDigest: runner.image.digest! },
        { name: "postgres", imageDigest: pgDigest },
      ],
      runner.image.digest,
      [{ name: "postgres", image: { digest: pgDigest } }],
    ),
  ).toBe(true);
  expect(
    allContainersMatchDigests(
      [
        { name: "runner", imageDigest: runner.image.digest! },
        { name: "postgres", imageDigest: "sha256:" + "c".repeat(64) },
      ],
      runner.image.digest,
      [{ name: "postgres", image: { digest: pgDigest } }],
    ),
  ).toBe(false);
});

test("createRunnerApp packs multiple runner containers and replicas while preserving single-container apps", async () => {
  const seen: unknown[] = [];
  const pgDigest = `sha256:${"e".repeat(64)}`;
  const client = new BunnyWriteClient({
    accessKey: "bunny-key",
    fetch: async (_input, init) => {
      seen.push(JSON.parse(String(init?.body)));
      return Response.json(
        { id: `app-packed-${seen.length}` },
        { status: 201 },
      );
    },
  });

  // Packed multi-container + multi-replica app (3 runner containers × 3 replicas + sidecar).
  await client.createRunnerApp({
    ...runner,
    runnerContainers: 3,
    replicas: 3,
    extraContainers: [
      {
        name: "postgres",
        registryId: "dockerhub",
        image: {
          namespace: "library",
          name: "postgres",
          tag: "16-alpine",
          digest: pgDigest,
        },
      },
    ],
  });

  // Single-runner app keeps exact legacy shape ("runner", min: 1, max: 1).
  await client.createRunnerApp({ ...runner, runnerContainers: 1, replicas: 1 });

  const packed = seen[0] as {
    autoScaling: { min: number; max: number };
    containerTemplates: Array<{
      name: string;
      environmentVariables: Array<{ name: string; value: string }>;
    }>;
  };
  expect(packed.autoScaling).toEqual({ min: 3, max: 3 });
  expect(packed.containerTemplates.map((t) => t.name)).toEqual([
    "runner-1",
    "runner-2",
    "runner-3",
    "postgres",
  ]);
  for (let i = 1; i <= 3; i++) {
    const env = Object.fromEntries(
      packed.containerTemplates[i - 1]!.environmentVariables.map(
        ({ name, value }) => [name, value],
      ),
    );
    expect(env.BUILDKITE_AGENT_NAME).toBe(`${runner.name}-c${i}`);
    expect(env.BUILDKITE_AGENT_SPAWN).toBe("1");
  }

  const single = seen[1] as {
    autoScaling: { min: number; max: number };
    containerTemplates: Array<{ name: string }>;
  };
  expect(single.autoScaling).toEqual({ min: 1, max: 1 });
  expect(single.containerTemplates.map((t) => t.name)).toEqual(["runner"]);

  // Rejects invalid runnerContainers, invalid replicas, and extra container colliding with runner-2.
  expect(
    await writeFailure(
      client.createRunnerApp({ ...runner, runnerContainers: 0 }),
    ),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });
  expect(
    await writeFailure(client.createRunnerApp({ ...runner, replicas: 0 })),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });
  expect(
    await writeFailure(
      client.createRunnerApp({
        ...runner,
        runnerContainers: 3,
        extraContainers: [
          {
            name: "runner-2",
            registryId: "dockerhub",
            image: {
              namespace: "library",
              name: "postgres",
              tag: "16-alpine",
              digest: pgDigest,
            },
          },
        ],
      }),
    ),
  ).toMatchObject({ kind: "invalid-request", details: { uncertain: false } });

  // allContainersMatchDigests handles packed runner-1..runner-3 + sidecars.
  expect(
    allContainersMatchDigests(
      [
        { name: "runner-1", imageDigest: runner.image.digest! },
        { name: "runner-2", imageDigest: runner.image.digest! },
        { name: "runner-3", imageDigest: runner.image.digest! },
        { name: "postgres", imageDigest: pgDigest },
      ],
      runner.image.digest,
      [{ name: "postgres", image: { digest: pgDigest } }],
    ),
  ).toBe(true);
});

test("createRunnerApp omits imageDigest for tag-derived non-default variants without a pinned digest", async () => {
  const { seen, fetch } = fixture(() =>
    Response.json({ id: "app-rust" }, { status: 201 }),
  );
  const client = new BunnyWriteClient({
    accessKey: "fixture-access-key",
    fetch,
  });
  expect(
    await client.createRunnerApp({
      ...runner,
      image: {
        namespace: runner.image.namespace,
        name: runner.image.name,
        tag: "0.1.0-rust",
      },
    }),
  ).toEqual({ id: "app-rust" });
  expect(seen).toHaveLength(1);
  const template = (
    seen[0]!.body as { containerTemplates: Array<Record<string, unknown>> }
  ).containerTemplates[0]!;
  expect(template.imageTag).toBe("0.1.0-rust");
  expect(template).not.toHaveProperty("imageDigest");

  // Unpinned runner digests still verify sidecar digests cleanly when runnerDigest is omitted.
  const pgDigest = `sha256:${"b".repeat(64)}`;
  expect(
    allContainersMatchDigests(
      [
        { name: "runner", imageDigest: "sha256:" + "d".repeat(64) },
        { name: "postgres", imageDigest: pgDigest },
      ],
      undefined,
      [{ name: "postgres", image: { digest: pgDigest } }],
    ),
  ).toBe(true);
});

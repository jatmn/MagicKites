import { expect, test } from "bun:test";
import { BuildkiteReadClient } from "./buildkite.ts";
import type { ProviderFetch } from "./http.ts";

const organization = "runner-pilot";
const token = "fixture-token";
const restOrigin = "https://api.buildkite.com";
const graphQLOrigin = "https://graphql.buildkite.com";
const agentsPath = `/v2/organizations/${organization}/agents`;
const queueId = "00000000-0000-4000-8000-000000000001";
const firstId = "00000000-0000-4000-8000-000000000002";
const secondId = "00000000-0000-4000-8000-000000000003";
const jobId = "00000000-0000-4000-8000-000000000004";
const graphqlId = "fixture-graphql-registration";

function firstRegistration() {
  return {
    id: firstId,
    graphql_id: graphqlId,
    name: "ci-linux-01",
    queue: "ci-linux",
    connection_state: "connected",
    meta_data: [
      "bunny-app-id=app-01",
      "bunny-pod-id=pod-01",
      "bunny-region=R1",
      "runner-release=0.1.0-pilot.1",
    ],
    job: { id: jobId },
    last_job_finished_at: "2026-11-28T08:00:00Z",
  };
}

async function withFixture(
  handler: (request: Request) => Response | Promise<Response>,
  exercise: (client: BuildkiteReadClient) => Promise<void>,
) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  const fetch: ProviderFetch = (upstream, init) => {
    const headers = new Headers(init.headers);
    headers.set("X-Fixture-Origin", upstream.origin);
    const local = new URL(server.url);
    local.pathname = upstream.pathname;
    local.search = upstream.search;
    return globalThis.fetch(local, { ...init, headers });
  };

  try {
    await exercise(new BuildkiteReadClient({ organization, token, fetch }));
  } finally {
    await server.stop(true);
  }
}

test("follows same-queue pagination and projects only needed registration data", async () => {
  const requests: (string | null)[][] = [];
  await withFixture((request) => {
    const url = new URL(request.url);
    requests.push([
      request.method,
      request.headers.get("X-Fixture-Origin"),
      request.headers.get("Authorization"),
      url.pathname,
      url.searchParams.get("cluster_queue_id"),
      url.searchParams.get("page"),
      url.searchParams.get("api_key"),
    ]);
    if (requests.length === 1) {
      // API links may include legacy credentials. Rebuild page URLs from the original request.
      const next = `${restOrigin}${agentsPath}?page=2&api_key=discard-me`;
      const link = `<${next}>; title="more, then done"; rel="prev next", <${next}>; rel="last"`;
      return Response.json([{ ...firstRegistration(), creator: { email: "ignored" } }], {
        headers: { Link: link },
      });
    }
    return Response.json([{
      ...firstRegistration(),
      id: secondId,
      name: "ci-linux-02",
      meta_data: ["bunny-app-id=app-02", "bunny-pod-id=pod-02", "bunny-pod-id=ambiguous"],
      job: null,
    }]);
  }, async (client) => {
    const agents = await client.listAgents(queueId);
    expect(agents[0]).toEqual({
      id: firstId,
      graphqlId,
      name: "ci-linux-01",
      queue: "ci-linux",
      connectionState: "connected",
      bunnyAppId: "app-01",
      bunnyPodId: "pod-01",
      bunnyRegion: "R1",
      runnerRelease: "0.1.0-pilot.1",
      jobId,
      lastJobFinishedAt: "2026-11-28T08:00:00Z",
    });
    expect(agents[1]).toMatchObject({ id: secondId, bunnyAppId: "app-02", bunnyPodId: null, jobId: null });
  });
  expect(requests).toEqual([
    ["GET", restOrigin, `Bearer ${token}`, agentsPath, queueId, "1", null],
    ["GET", restOrigin, `Bearer ${token}`, agentsPath, queueId, "2", null],
  ]);
});

test.each([
  { organization, token: undefined! },
  { organization: undefined!, token },
])("rejects missing Buildkite configuration during construction", (options) => {
  expect(() => new BuildkiteReadClient(options)).toThrow("Provider read failed (invalid-request)");
});

test.each([
  {
    "RateLimit-Remaining": "80",
    "RateLimit-Reset": "120",
    "RateLimit-User-Remaining": "0",
    "RateLimit-User-Reset": "42",
  },
  {
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": "42",
    "RateLimit-User-Remaining": "0",
    "RateLimit-User-Reset": "30",
  },
])("returns the longest exhausted Buildkite quota delay when it exceeds the deadline", async (headers) => {
  let requests = 0;
  await withFixture(() => {
    requests += 1;
    return new Response("private provider error", { status: 429, headers });
  }, async (client) => {
    await expect(client.listAgents(queueId)).rejects.toMatchObject({
      kind: "rate-limited",
      status: 429,
      retryAfterMs: 42_000,
      message: "Provider read failed (rate-limited)",
    });
  });
  expect(requests).toBe(1);
});

test.each([
  `https://example.invalid${agentsPath}?page=2`,
  `${restOrigin}/v2/organizations/other-org/agents?page=2`,
  `${restOrigin}${agentsPath}?page=2&cluster_queue_id=${secondId}`,
  `${restOrigin}${agentsPath}?page=1`,
])("rejects an out-of-scope or cyclic pagination link before sending another request", async (next) => {
  let requests = 0;
  await withFixture(() => {
    requests += 1;
    return Response.json([firstRegistration()], { headers: { Link: `<${next}>; rel="next"` } });
  }, async (client) => {
    await expect(client.listAgents(queueId)).rejects.toMatchObject({ kind: "invalid-response" });
  });
  expect(requests).toBe(1);
});

test("loads an offline agent directly by its immutable ID", async () => {
  const requestedPaths: string[] = [];
  await withFixture((request) => {
    requestedPaths.push(new URL(request.url).pathname);
    return Response.json({ ...firstRegistration(), connection_state: "disconnected", job: null });
  }, async (client) => {
    expect(await client.getAgent(firstId)).toMatchObject({
      id: firstId,
      connectionState: "disconnected",
      jobId: null,
    });
  });
  expect(requestedPaths).toEqual([`${agentsPath}/${firstId}`]);
});

test("reconciles known IDs skipped when a registration disappears between pages", async () => {
  const tailId = "00000000-0000-4000-8000-000000000005";
  const missingId = "00000000-0000-4000-8000-000000000006";
  const known = { ...firstRegistration(), id: secondId };
  const firstPage = [
    firstRegistration(),
    ...Array.from({ length: 99 }, (_, index) => ({
      ...firstRegistration(),
      id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
    })),
  ];
  let registrations = [...firstPage, known, { ...firstRegistration(), id: tailId }];
  const idReads: string[] = [];

  await withFixture((request) => {
    const url = new URL(request.url);
    if (url.pathname !== agentsPath) {
      const id = url.pathname.slice(agentsPath.length + 1);
      idReads.push(id);
      return id === secondId ? Response.json(known) : new Response(null, { status: 404 });
    }

    const page = Number(url.searchParams.get("page"));
    const perPage = Number(url.searchParams.get("per_page"));
    const items = registrations.slice((page - 1) * perPage, page * perPage);
    if (page === 1) {
      registrations = registrations.slice(1);
      const next = `<${restOrigin}${agentsPath}?page=2>; rel="next"`;
      return Response.json(items, { headers: { Link: next } });
    }
    return Response.json(items);
  }, async (client) => {
    const { listed, directlyChecked } = await client.reconcileAgents(queueId, [firstId, secondId, secondId, missingId]);
    expect(listed.map(({ id }) => id)).toEqual([...firstPage.map(({ id }) => id), tailId]);
    expect(directlyChecked.get(secondId)).toMatchObject({ id: secondId, connectionState: "connected" });
    expect(directlyChecked.get(missingId)).toBeNull();
  });
  expect(idReads).toEqual([secondId, missingId]);
});

test("propagates a failed direct read during agent reconciliation", async () => {
  await withFixture((request) => new URL(request.url).pathname === agentsPath
    ? Response.json([])
    : new Response(null, { status: 403 }), async (client) => {
    await expect(client.reconcileAgents(queueId, [secondId])).rejects.toMatchObject({ kind: "forbidden" });
  });
});

function graphqlAgent() {
  return {
    id: graphqlId,
    uuid: firstId,
    connectionState: "connected",
    isRunningJob: false,
    job: null,
    paused: true,
    pausedAt: "2026-11-28T08:00:00Z",
    pausedNote: "operator maintenance",
    pausedTimeoutInMinutes: 5,
  };
}

test("uses a scoped GraphQL read to keep a restricted busy agent distinct from idle and offline", async () => {
  const activitySamples = [
    { isRunningJob: true },
    { isRunningJob: true, job: { uuid: jobId } },
    { connectionState: "CONNECTED" },
    { connectionState: "STOPPED" },
    { connectionState: "stopping" },
    { connectionState: "UNRECOGNIZED" },
    { job: { uuid: jobId } },
  ];
  const graphRequests: (string | null)[][] = [];
  const requestBodies: unknown[] = [];

  await withFixture(async (request) => {
    if (request.method === "GET") return Response.json(firstRegistration());
    const sample = activitySamples[graphRequests.length];
    graphRequests.push([
      new URL(request.url).pathname,
      request.headers.get("X-Fixture-Origin"),
      request.headers.get("Authorization"),
      request.headers.get("Content-Type"),
    ]);
    requestBodies.push(await request.json());
    return Response.json({ data: { agent: { ...graphqlAgent(), ...sample } } });
  }, async (client) => {
    const registration = await client.getAgent(firstId);
    const statuses = [];
    for (const _sample of activitySamples) statuses.push(await client.getAgentStatus(registration));
    expect(statuses.map(({ activity }) => activity)).toEqual([
      { kind: "busy", jobId: null },
      { kind: "busy", jobId },
      { kind: "idle" },
      { kind: "offline" },
      { kind: "unknown" },
      { kind: "unknown" },
      { kind: "unknown" },
    ]);
    expect(statuses[0]).toMatchObject({
      connectionState: "connected",
      paused: true,
      pausedAt: "2026-11-28T08:00:00Z",
      pausedNote: "operator maintenance",
      pausedTimeoutInMinutes: 5,
    });
  });

  expect(graphRequests).toHaveLength(activitySamples.length);
  for (const request of graphRequests) {
    expect(request).toEqual(["/v1", graphQLOrigin, `Bearer ${token}`, "application/json"]);
  }
  for (const body of requestBodies) {
    expect(body).toMatchObject({
      query: expect.stringContaining("agent(slug: $slug)"),
      variables: { slug: `${organization}/${firstId}` },
    });
  }
});

test("accepts a null pause timeout only when the GraphQL agent is unpaused", async () => {
  let paused = false;
  await withFixture((request) => {
    if (request.method === "GET") return Response.json(firstRegistration());
    const agent = { ...graphqlAgent(), paused, pausedAt: null, pausedNote: null, pausedTimeoutInMinutes: null };
    return Response.json({ data: { agent } });
  }, async (client) => {
    const registration = await client.getAgent(firstId);
    expect(await client.getAgentStatus(registration)).toMatchObject({
      activity: { kind: "idle" },
      paused: false,
      pausedTimeoutInMinutes: null,
    });
    paused = true;
    await expect(client.getAgentStatus(registration)).rejects.toMatchObject({ kind: "invalid-response" });
  });
});

test("rejects mismatched and partial GraphQL results without returning error payloads", async () => {
  const graphResponses = [
    { data: { agent: { ...graphqlAgent(), uuid: secondId } } },
    {
      data: { agent: graphqlAgent() },
      errors: [{ message: "private provider error" }],
    },
  ];

  await withFixture((request) => {
    if (request.method === "GET") return Response.json(firstRegistration());
    return Response.json(graphResponses.shift());
  }, async (client) => {
    const registration = await client.getAgent(firstId);
    await expect(client.getAgentStatus(registration)).rejects.toMatchObject({ kind: "invalid-response" });
    await expect(client.getAgentStatus(registration)).rejects.toThrow("Provider read failed (invalid-response)");
  });
});

test("reads completed command facts only from the requested Buildkite registration", async () => {
  const startedAt = "2026-11-28T08:01:00Z";
  const runnableAt = "2026-11-28T08:00:00Z";
  const finishedAt = "2026-11-28T08:03:00Z";
  const node = { uuid: jobId, agent: { uuid: firstId }, runnableAt, startedAt, finishedAt, state: "FINISHED", passed: false, softFailed: true };
  await withFixture(async (request) => {
    const body = await request.json() as { query: string; variables: { slug: string } };
    expect(body.variables.slug).toBe(`${organization}/${firstId}`);
    expect(body.query).toContain("jobs(first: 25, type: [COMMAND])");
    return Response.json({ data: { agent: { id: graphqlId, uuid: firstId, connectedAt: runnableAt, jobs: {
      pageInfo: { hasNextPage: true },
      edges: [{ node }, { node: { ...node, agent: { uuid: secondId } } }, { node: { ...node, state: "RUNNING" } }],
    } } } });
  }, async (client) => {
    expect(await client.getAgentJobs({ id: firstId, graphqlId })).toEqual({
      connectedAt: Date.parse(runnableAt), complete: false, jobs: [{
        id: jobId, outcome: "soft-failed", runnableAt: Date.parse(runnableAt), startedAt: Date.parse(startedAt), finishedAt: Date.parse(finishedAt),
      }],
    });
    await expect(client.getAgentJobs({ id: firstId, graphqlId: "another-agent" })).rejects.toThrow("invalid-response");
  });
});

test("reserves low GraphQL quota for status reads and stops retrying analytics", async () => {
  let statusReads = 0;
  let jobReads = 0;
  await withFixture(async (request) => {
    if (request.method === "GET") return Response.json(firstRegistration());
    const { query } = await request.json() as { query: string };
    if (query.includes("AgentStatus")) {
      statusReads++;
      return Response.json({ data: { agent: graphqlAgent() } }, { headers: {
        "RateLimit-User-Remaining": "900", "RateLimit-User-Reset": "30",
      } });
    }
    jobReads++;
    return Response.json({}, { status: 429, headers: { "Retry-After": "0" } });
  }, async (client) => {
    const registration = await client.getAgent(firstId);
    await expect(client.getAgentJobs(registration)).rejects.toMatchObject({ kind: "rate-limited" });
    expect(jobReads).toBe(1);
    await client.getAgentStatus(registration);
    await expect(client.getAgentJobs(registration)).rejects.toMatchObject({ kind: "rate-limited" });
    await client.getAgentStatus(registration);
    expect(statusReads).toBe(2);
    expect(jobReads).toBe(1);
  });

  await withFixture(async (request) => {
    if (request.method === "GET") return Response.json(firstRegistration());
    const { query } = await request.json() as { query: string };
    expect(query).toContain("AgentStatus");
    return Response.json({ data: { agent: graphqlAgent() } }, { headers: {
      "RateLimit-Remaining": "3950", "RateLimit-Reset": "30",
    } });
  }, async (client) => {
    const registration = await client.getAgent(firstId);
    await client.getAgentStatus(registration);
    await expect(client.getAgentJobs(registration)).rejects.toMatchObject({ kind: "rate-limited" });
  });
});

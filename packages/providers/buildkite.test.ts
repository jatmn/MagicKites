import { expect, setSystemTime, test } from "bun:test";
import {
  BuildkiteReadClient,
  BuildkiteWriteClient,
  type BuildkiteLiveJob,
} from "./buildkite.ts";
import type { ApiMeter, ProviderFetch } from "./http.ts";

const organization = "runner-pilot";
const token = "fixture-token";
const restOrigin = "https://api.buildkite.com";
const graphQLOrigin = "https://graphql.buildkite.com";
const agentsPath = `/v2/organizations/${organization}/agents`;
const queueId = "00000000-0000-4000-8000-000000000001";
const firstId = "00000000-0000-4000-8000-000000000002";
const secondId = "00000000-0000-4000-8000-000000000003";
const jobId = "00000000-0000-4000-8000-000000000004";
const canceledJobId = "00000000-0000-4000-8000-000000000044";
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
  meter?: ApiMeter,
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
    await exercise(
      new BuildkiteReadClient({
        organization,
        token,
        fetch,
        ...(meter ? { meter } : {}),
      }),
    );
  } finally {
    await server.stop(true);
  }
}

test("follows same-queue pagination and projects only needed registration data", async () => {
  const requests: (string | null)[][] = [];
  await withFixture(
    (request) => {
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
        return Response.json(
          [{ ...firstRegistration(), creator: { email: "ignored" } }],
          {
            headers: { Link: link },
          },
        );
      }
      return Response.json([
        {
          ...firstRegistration(),
          id: secondId,
          name: "ci-linux-02",
          meta_data: [
            "bunny-app-id=app-02",
            "bunny-pod-id=pod-02",
            "bunny-pod-id=ambiguous",
          ],
          job: null,
        },
      ]);
    },
    async (client) => {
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
      expect(agents[1]).toMatchObject({
        id: secondId,
        bunnyAppId: "app-02",
        bunnyPodId: null,
        jobId: null,
      });
    },
  );
  expect(requests).toEqual([
    ["GET", restOrigin, `Bearer ${token}`, agentsPath, queueId, "1", null],
    ["GET", restOrigin, `Bearer ${token}`, agentsPath, queueId, "2", null],
  ]);
});

test.each([
  { organization, token: undefined! },
  { organization: undefined!, token },
])("rejects missing Buildkite configuration during construction", (options) => {
  expect(() => new BuildkiteReadClient(options)).toThrow(
    "Provider read failed (invalid-request)",
  );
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
])(
  "returns the longest exhausted Buildkite quota delay when it exceeds the deadline",
  async (headers) => {
    let requests = 0;
    await withFixture(
      () => {
        requests += 1;
        return new Response("private provider error", { status: 429, headers });
      },
      async (client) => {
        await expect(client.listAgents(queueId)).rejects.toMatchObject({
          kind: "rate-limited",
          status: 429,
          retryAfterMs: 42_000,
          message: "Provider read failed (rate-limited)",
        });
      },
    );
    expect(requests).toBe(1);
  },
);

test.each([
  `https://example.invalid${agentsPath}?page=2`,
  `${restOrigin}/v2/organizations/other-org/agents?page=2`,
  `${restOrigin}${agentsPath}?page=2&cluster_queue_id=${secondId}`,
  `${restOrigin}${agentsPath}?page=1`,
])(
  "rejects an out-of-scope or cyclic pagination link before sending another request",
  async (next) => {
    let requests = 0;
    await withFixture(
      () => {
        requests += 1;
        return Response.json([firstRegistration()], {
          headers: { Link: `<${next}>; rel="next"` },
        });
      },
      async (client) => {
        await expect(client.listAgents(queueId)).rejects.toMatchObject({
          kind: "invalid-response",
        });
      },
    );
    expect(requests).toBe(1);
  },
);

test("an agent's running job carries the pipeline and build a forced replacement cancels it by", async () => {
  await withFixture(
    () =>
      Response.json({
        ...firstRegistration(),
        job: {
          id: jobId,
          graphql_id: "fixture-graphql-job",
          build_url: `https://api.buildkite.com/v2/organizations/${organization}/pipelines/example-pipeline/builds/42`,
        },
      }),
    async (client) => {
      expect((await client.getAgent(firstId)).job).toEqual({
        pipelineSlug: "example-pipeline",
        buildNumber: 42,
        jobId,
        graphqlId: "fixture-graphql-job",
      });
    },
  );
  // A job without a build it can be canceled through has no reference.
  await withFixture(
    () => Response.json(firstRegistration()),
    async (client) => {
      const agent = await client.getAgent(firstId);
      expect(agent.jobId).toBe(jobId);
      expect(agent.job).toBeUndefined();
    },
  );
});

test("loads an offline agent directly by its immutable ID", async () => {
  const requestedPaths: string[] = [];
  await withFixture(
    (request) => {
      requestedPaths.push(new URL(request.url).pathname);
      return Response.json({
        ...firstRegistration(),
        connection_state: "disconnected",
        job: null,
      });
    },
    async (client) => {
      expect(await client.getAgent(firstId)).toMatchObject({
        id: firstId,
        connectionState: "disconnected",
        jobId: null,
      });
    },
  );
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
  let registrations = [
    ...firstPage,
    known,
    { ...firstRegistration(), id: tailId },
  ];
  const idReads: string[] = [];

  await withFixture(
    (request) => {
      const url = new URL(request.url);
      if (url.pathname !== agentsPath) {
        const id = url.pathname.slice(agentsPath.length + 1);
        idReads.push(id);
        return id === secondId
          ? Response.json(known)
          : new Response(null, { status: 404 });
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
    },
    async (client) => {
      const { listed, directlyChecked } = await client.reconcileAgents(
        queueId,
        [firstId, secondId, secondId, missingId],
      );
      expect(listed.map(({ id }) => id)).toEqual([
        ...firstPage.map(({ id }) => id),
        tailId,
      ]);
      expect(directlyChecked.get(secondId)).toMatchObject({
        id: secondId,
        connectionState: "connected",
      });
      expect(directlyChecked.get(missingId)).toBeNull();
    },
  );
  expect(idReads).toEqual([secondId, missingId]);
});

test("propagates a failed direct read during agent reconciliation", async () => {
  await withFixture(
    (request) =>
      new URL(request.url).pathname === agentsPath
        ? Response.json([])
        : new Response(null, { status: 403 }),
    async (client) => {
      await expect(
        client.reconcileAgents(queueId, [secondId]),
      ).rejects.toMatchObject({ kind: "forbidden" });
    },
  );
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

  await withFixture(
    async (request) => {
      if (request.method === "GET") return Response.json(firstRegistration());
      const sample = activitySamples[graphRequests.length];
      graphRequests.push([
        new URL(request.url).pathname,
        request.headers.get("X-Fixture-Origin"),
        request.headers.get("Authorization"),
        request.headers.get("Content-Type"),
      ]);
      requestBodies.push(await request.json());
      return Response.json({
        data: { agent: { ...graphqlAgent(), ...sample } },
      });
    },
    async (client) => {
      const registration = await client.getAgent(firstId);
      const statuses = [];
      for (const _sample of activitySamples)
        statuses.push(await client.getAgentStatus(registration));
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
    },
  );

  expect(graphRequests).toHaveLength(activitySamples.length);
  for (const request of graphRequests) {
    expect(request).toEqual([
      "/v1",
      graphQLOrigin,
      `Bearer ${token}`,
      "application/json",
    ]);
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
  await withFixture(
    (request) => {
      if (request.method === "GET") return Response.json(firstRegistration());
      const agent = {
        ...graphqlAgent(),
        paused,
        pausedAt: null,
        pausedNote: null,
        pausedTimeoutInMinutes: null,
      };
      return Response.json({ data: { agent } });
    },
    async (client) => {
      const registration = await client.getAgent(firstId);
      expect(await client.getAgentStatus(registration)).toMatchObject({
        activity: { kind: "idle" },
        paused: false,
        pausedTimeoutInMinutes: null,
      });
      paused = true;
      await expect(client.getAgentStatus(registration)).rejects.toMatchObject({
        kind: "invalid-response",
      });
    },
  );
});

test("rejects mismatched and partial GraphQL results without returning error payloads", async () => {
  const graphResponses = [
    { data: { agent: { ...graphqlAgent(), uuid: secondId } } },
    {
      data: { agent: graphqlAgent() },
      errors: [{ message: "private provider error" }],
    },
  ];

  await withFixture(
    (request) => {
      if (request.method === "GET") return Response.json(firstRegistration());
      return Response.json(graphResponses.shift());
    },
    async (client) => {
      const registration = await client.getAgent(firstId);
      await expect(client.getAgentStatus(registration)).rejects.toMatchObject({
        kind: "invalid-response",
      });
      await expect(client.getAgentStatus(registration)).rejects.toThrow(
        "Provider read failed (invalid-response)",
      );
    },
  );
});

test("reads completed command facts only from the requested Buildkite registration", async () => {
  const startedAt = "2026-11-28T08:01:00Z";
  const runnableAt = "2026-11-28T08:00:00Z";
  const finishedAt = "2026-11-28T08:03:00Z";
  const node = {
    uuid: jobId,
    agent: { uuid: firstId },
    runnableAt,
    startedAt,
    finishedAt,
    state: "FINISHED",
    passed: false,
    softFailed: true,
    build: { uuid: secondId, number: 7, branch: "fix/tests" },
    pipeline: {
      name: "App CI",
      slug: "app",
      repository: { url: "git@github.com:org/app.git" },
    },
    label: null,
    step: { key: "unit" },
    url: "https://buildkite.com/org/app/builds/7#" + jobId,
    exitStatus: "0",
  };
  const canceled = {
    ...node,
    uuid: canceledJobId,
    state: "CANCELED",
    finishedAt: null,
    canceledAt: finishedAt,
    exitStatus: "-1",
    signal: "SIGTERM",
    signalReason: "AGENT_STOP",
    build: { ...node.build, canceledBy: { name: "Example User" } },
  };
  await withFixture(
    async (request) => {
      const body = (await request.json()) as {
        query: string;
        variables: Record<string, string>;
      };
      if (body.query.includes("SharedAnalyticsJobs")) {
        expect(body.variables).toEqual({
          s0: organization + "/" + jobId,
          s2: organization + "/" + canceledJobId,
          s3: organization + "/" + secondId,
          s4: organization + "/" + firstId,
          s5: organization + "/" + queueId,
        });
        const agent = {
          uuid: firstId,
          metaData: ["bunny-app-id=app", "bunny-pod-id=pod", "bunny-region=DE"],
          clusterQueue: { uuid: queueId },
        };
        return Response.json({
          data: {
            j0: { ...node, agent },
            j2: { ...canceled, agent },
            j3: { ...node, uuid: secondId, state: "RUNNING", agent },
            j4: { ...node, uuid: firstId, agent },
            j5: {
              ...node,
              uuid: queueId,
              agent: { ...agent, metaData: ["bunny-app-id=app"] },
            },
          },
          errors: [{ path: ["j4", "build", "number"] }],
        });
      }
      expect(body.variables.slug).toBe(`${organization}/${firstId}`);
      expect(body.query).toContain("jobs(first: 25, type: [COMMAND])");
      expect(body.query).toContain(
        "build { number uuid branch canceledBy { name } }",
      );
      expect(body.query).toContain("pipeline { name slug repository { url } }");
      expect(body.query).toContain(
        "label url exitStatus signal signalReason step { key }",
      );
      return Response.json({
        data: {
          agent: {
            id: graphqlId,
            uuid: firstId,
            connectedAt: runnableAt,
            jobs: {
              pageInfo: { hasNextPage: true },
              edges: [
                { node },
                { node: { ...node, agent: { uuid: secondId } } },
                { node: { ...node, state: "RUNNING" } },
                { node: canceled },
              ],
            },
          },
        },
      });
    },
    async (client) => {
      expect(await client.getAgentJobs({ id: firstId, graphqlId })).toEqual({
        connectedAt: Date.parse(runnableAt),
        complete: false,
        jobs: [
          {
            source: "buildkite",
            buildId: secondId,
            buildNumber: 7,
            branch: "fix/tests",
            pipelineName: "App CI",
            pipelineSlug: "app",
            repository: "org/app",
            label: "unit",
            webUrl: node.url,
            exitStatus: 0,
            signal: null,
            signalReason: null,
            canceledBy: null,
            id: jobId,
            outcome: "soft-failed",
            runnableAt: Date.parse(runnableAt),
            startedAt: Date.parse(startedAt),
            finishedAt: Date.parse(finishedAt),
          },
          {
            source: "buildkite",
            buildId: secondId,
            buildNumber: 7,
            branch: "fix/tests",
            pipelineName: "App CI",
            pipelineSlug: "app",
            repository: "org/app",
            label: "unit",
            webUrl: node.url,
            exitStatus: -1,
            signal: "SIGTERM",
            signalReason: "agent_stop",
            canceledBy: "Example User",
            id: canceledJobId,
            outcome: "canceled",
            runnableAt: Date.parse(runnableAt),
            startedAt: Date.parse(startedAt),
            finishedAt: Date.parse(finishedAt),
          },
        ],
      });
      await expect(
        client.getAgentJobs({ id: firstId, graphqlId: "another-agent" }),
      ).rejects.toThrow("invalid-response");
      const claim = { organization, jobId, queueId, appId: "app" };
      expect(
        await client.getSharedJobs([
          { ...claim, queueId: secondId },
          { ...claim, organization: "another-org" },
          { ...claim, jobId: canceledJobId },
          { ...claim, jobId: secondId },
          { ...claim, jobId: firstId },
          { ...claim, jobId: queueId },
        ]),
      ).toMatchObject([
        null,
        null,
        { outcome: "canceled", canceledBy: "Example User", region: "DE" },
        null,
        null,
        null,
      ]);
    },
  );
});

test("reserves low GraphQL quota for status reads and stops retrying analytics", async () => {
  let statusReads = 0;
  let jobReads = 0;
  await withFixture(
    async (request) => {
      if (request.method === "GET") return Response.json(firstRegistration());
      const { query } = (await request.json()) as { query: string };
      if (query.includes("AgentStatus")) {
        statusReads++;
        return Response.json(
          { data: { agent: graphqlAgent() } },
          {
            headers: {
              "RateLimit-User-Remaining": "900",
              "RateLimit-User-Reset": "30",
            },
          },
        );
      }
      jobReads++;
      return Response.json(
        {},
        { status: 429, headers: { "Retry-After": "0" } },
      );
    },
    async (client) => {
      const registration = await client.getAgent(firstId);
      await expect(client.getAgentJobs(registration)).rejects.toMatchObject({
        kind: "rate-limited",
      });
      expect(jobReads).toBe(1);
      await client.getAgentStatus(registration);
      await expect(client.getAgentJobs(registration)).rejects.toMatchObject({
        kind: "rate-limited",
      });
      await client.getAgentStatus(registration);
      expect(statusReads).toBe(2);
      expect(jobReads).toBe(1);
    },
  );

  for (const remaining of ["3950", "4160"]) {
    await withFixture(
      async (request) => {
        if (request.method === "GET") return Response.json(firstRegistration());
        const { query } = (await request.json()) as { query: string };
        expect(query).toContain("AgentStatus");
        return Response.json(
          { data: { agent: graphqlAgent() } },
          {
            headers: {
              "RateLimit-Remaining": remaining,
              "RateLimit-Reset": "30",
            },
          },
        );
      },
      async (client) => {
        const registration = await client.getAgent(firstId);
        await client.getAgentStatus(registration);
        await expect(client.getAgentJobs(registration)).rejects.toMatchObject({
          kind: "rate-limited",
        });
      },
    );
  }
});

const preflightQueue = {
  clusterId: firstId,
  queueId,
  queueKey: "fixture-queue",
};
const preflightIdentity = {
  uuid: secondId,
  token_type: "cluster",
  organization_slug: organization,
  cluster_uuid: preflightQueue.clusterId,
  organization_queue_key: preflightQueue.queueKey,
};
const preflightQueueEntry = {
  id: queueId,
  key: preflightQueue.queueKey,
  hosted: false,
  dispatch_paused: false,
};
const preflightScope = {
  id: secondId,
  allow_all_queues: false,
  allowed_queue_ids: [queueId],
  permissions: ["run_jobs"],
  revoked_at: null,
  expires_at: null,
};
const preflightQueuePath = `/v2/organizations/${organization}/clusters/${preflightQueue.clusterId}/queues/${queueId}`;
const preflightScopePath = `/v2/organizations/${organization}/clusters/${preflightQueue.clusterId}/tokens/${secondId}`;

function preflightFixture({
  identity = () => Response.json(preflightIdentity),
  queue = () => Response.json(preflightQueueEntry),
  scope = () => Response.json(preflightScope),
  tokenReadTimeoutMs,
}: {
  identity?: (signal: AbortSignal) => Promise<Response> | Response;
  queue?: () => Response;
  scope?: () => Response;
  tokenReadTimeoutMs?: number;
} = {}) {
  const reads: string[] = [];
  const agentToken = "fake-agent-credential";
  const client = new BuildkiteReadClient({
    organization,
    token,
    ...(tokenReadTimeoutMs !== undefined ? { tokenReadTimeoutMs } : {}),
    async fetch(url, init) {
      reads.push(url.pathname);
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("error");
      const authorization = new Headers(init.headers).get("Authorization");
      if (url.pathname === "/v3/token") {
        expect(url.origin).toBe(restOrigin.replace("api.", "agent."));
        expect(authorization).toBe(`Token ${agentToken}`);
        return identity(init.signal!);
      }
      expect(url.origin).toBe(restOrigin);
      expect(authorization).toBe(`Bearer ${token}`);
      if (url.pathname === preflightQueuePath) return queue();
      expect(url.pathname).toBe(preflightScopePath);
      expect(url.searchParams.get("include_revoked")).toBe("true");
      return scope();
    },
  });
  return {
    reads,
    run: (purpose?: "queue-move") =>
      client.preflightAgentToken(
        agentToken,
        preflightQueue,
        new AbortController().signal,
        () => Date.UTC(2030, 0, 1),
        purpose,
      ),
  };
}

test("preflights a token through read-only identity, queue and token scope requests", async () => {
  const { reads, run } = preflightFixture();
  expect(await run()).toEqual({ status: "verified", warnings: [] });
  expect(reads.sort()).toEqual(
    ["/v3/token", preflightQueuePath, preflightScopePath].sort(),
  );
});

test.each([
  [
    "wrong organization",
    { organization_slug: "other-fixture-org" },
    "agent-token-organization-mismatch",
  ],
  ["wrong cluster", { cluster_uuid: jobId }, "agent-token-cluster-mismatch"],
  [
    "wrong identity queue key",
    { organization_queue_key: "other-fixture-queue" },
    "agent-token-queue-mismatch",
  ],
  [
    "unclustered token",
    { token_type: "unclustered", cluster_uuid: "" },
    "agent-token-unclustered",
  ],
  [
    "legacy token",
    { token_type: "legacy", cluster_uuid: "" },
    "agent-token-unclustered",
  ],
] as const)(
  "rejects %s before the token scope read",
  async (_case, fields, code) => {
    const { reads, run } = preflightFixture({
      identity: () => Response.json({ ...preflightIdentity, ...fields }),
    });
    expect(await run()).toMatchObject({ status: "rejected", code });
    expect(reads).not.toContain(preflightScopePath);
  },
);

test("rejects a mismatched identity queue UUID even when scope is forbidden and the key is absent", async () => {
  const { reads, run } = preflightFixture({
    identity: () =>
      Response.json({
        ...preflightIdentity,
        organization_queue_key: "",
        organization_queue_uuid: jobId,
      }),
    scope: () => new Response(null, { status: 403 }),
  });
  expect(await run()).toMatchObject({
    status: "rejected",
    code: "agent-token-queue-mismatch",
  });
  expect(reads).not.toContain(preflightScopePath);
});

test("marks a malformed identity queue UUID as unverified", async () => {
  const { reads, run } = preflightFixture({
    identity: () =>
      Response.json({
        ...preflightIdentity,
        organization_queue_uuid: "malformed-queue-uuid",
      }),
  });
  expect(await run()).toMatchObject({ status: "unverified" });
  expect(reads).toContain(preflightScopePath);
});

test.each([
  [
    "absent queue",
    () => new Response(null, { status: 404 }),
    "agent-token-queue-missing",
  ],
  [
    "hosted queue",
    () => Response.json({ ...preflightQueueEntry, hosted: true }),
    "agent-token-queue-hosted",
  ],
  [
    "queue key changed",
    () => Response.json({ ...preflightQueueEntry, key: "changed" }),
    "agent-token-queue-key-mismatch",
  ],
  [
    "wrong queue record",
    () => Response.json({ ...preflightQueueEntry, id: jobId }),
    "agent-token-queue-unavailable",
  ],
] as const)(
  "rejects %s despite an unavailable identity endpoint",
  async (_case, queue, code) => {
    const { run } = preflightFixture({
      identity: () => new Response(null, { status: 503 }),
      queue,
    });
    expect(await run()).toMatchObject({ status: "rejected", code });
  },
);

test.each([
  [
    "revoked token",
    { revoked_at: "2029-01-01T00:00:00Z" },
    "agent-token-revoked",
  ],
  [
    "revoked agent access",
    { agent_access_revoked_at: "2029-01-01T00:00:00Z" },
    "agent-token-revoked",
  ],
  [
    "expired token",
    { expires_at: "2030-01-01T00:00:00Z" },
    "agent-token-expired",
  ],
  ["queue denied", { allowed_queue_ids: [jobId] }, "agent-token-queue-denied"],
  ["empty queue scope", { allowed_queue_ids: [] }, "agent-token-queue-denied"],
] as const)(
  "rejects %s from token restrictions",
  async (_case, fields, code) => {
    const { run } = preflightFixture({
      scope: () => Response.json({ ...preflightScope, ...fields }),
    });
    expect(await run()).toMatchObject({ status: "rejected", code });
  },
);

test("queue moves require verified, exclusive run_jobs scope and enabled dispatch", async () => {
  expect(await preflightFixture().run("queue-move")).toMatchObject({
    status: "verified",
    queueMoveReady: true,
  });
  await Promise.all(
    [
      { allow_all_queues: true },
      { allowed_queue_ids: [queueId, jobId] },
      { allowed_queue_ids: null },
      { permissions: [] },
      { permissions: null },
    ].map(async (scope) => {
      const check = preflightFixture({
        scope: () => Response.json({ ...preflightScope, ...scope }),
      });
      expect(await check.run("queue-move")).toMatchObject({
        status: "rejected",
        code: "agent-token-queue-scope-required",
      });
    }),
  );
  await Promise.all(
    [true, undefined].map(async (dispatch_paused) => {
      const check = preflightFixture({
        queue: () => Response.json({ ...preflightQueueEntry, dispatch_paused }),
      });
      expect(await check.run("queue-move")).toMatchObject({
        status: "rejected",
        field: "queueId",
      });
    }),
  );
  for (const result of await Promise.all([
    preflightFixture({ scope: () => new Response(null, { status: 503 }) }).run(
      "queue-move",
    ),
    preflightFixture({
      identity: () => new Response(null, { status: 429 }),
    }).run("queue-move"),
  ]))
    expect(result).toMatchObject({
      status: "rejected",
      code: "agent-token-queue-unavailable",
      field: "agentToken",
    });
  expect(
    await preflightFixture({
      scope: () => new Response(null, { status: 503 }),
    }).run(),
  ).toMatchObject({
    status: "unverified",
  });
  const unverified = preflightFixture({ identity: () => Response.json({}) });
  expect(await unverified.run("queue-move")).toMatchObject({
    status: "rejected",
  });
});

test("allows all-queue access and warns about paused dispatch, job permissions and egress", async () => {
  const { run } = preflightFixture({
    identity: () =>
      Response.json({ ...preflightIdentity, organization_queue_key: "" }),
    queue: () =>
      Response.json({ ...preflightQueueEntry, dispatch_paused: true }),
    scope: () =>
      Response.json({
        ...preflightScope,
        allow_all_queues: true,
        allowed_queue_ids: [],
        permissions: [],
        allowed_ip_addresses: "fake-allow-list",
      }),
  });
  expect(await run()).toEqual({
    status: "verified",
    warnings: [
      expect.stringContaining("dispatch is paused"),
      expect.stringContaining("run_jobs"),
      expect.stringContaining("egress"),
    ],
    warningDetails: [
      {
        code: "queue-dispatch-paused",
        message: expect.stringContaining("dispatch is paused"),
      },
      {
        code: "token-missing-run-jobs",
        message: expect.stringContaining("run_jobs"),
      },
      {
        code: "token-ip-allow-list",
        message: expect.stringContaining("egress"),
      },
    ],
  });
});

test.each(["0.0.0.0/0", " 0.0.0.0/0, 0.0.0.0/0 "])(
  "omits the egress warning for unrestricted IPv4 (%s)",
  async (allowed) => {
    const { run } = preflightFixture({
      scope: () =>
        Response.json({ ...preflightScope, allowed_ip_addresses: allowed }),
    });
    expect(await run()).toEqual({ status: "verified", warnings: [] });
  },
);

test.each([401, 403])(
  "distinguishes identity HTTP %i from unavailable verification",
  async (status) => {
    const { run } = preflightFixture({
      identity: () => new Response(null, { status }),
    });
    expect(await run()).toMatchObject({
      status: "rejected",
      code: `agent-token-auth-${status}`,
    });
  },
);

test.each([201, 404, 503])(
  "allows unverified saves after identity HTTP %i and still checks the queue",
  async (status) => {
    const { reads, run } = preflightFixture({
      identity: () => Response.json(preflightIdentity, { status }),
    });
    expect(await run()).toMatchObject({
      status: "unverified",
      warnings: expect.arrayContaining([
        expect.stringContaining("first runner registration"),
      ]),
    });
    expect(reads).toContain(preflightQueuePath);
    expect(reads).not.toContain(preflightScopePath);
  },
);

test("lets the identity read time out without cancelling the queue check", async () => {
  const { reads, run } = preflightFixture({
    tokenReadTimeoutMs: 50,
    identity: (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
  });
  expect(await run()).toMatchObject({ status: "unverified" });
  expect(reads).toContain(preflightQueuePath);
});

test("treats identity transport and schema failures as unverified", async () => {
  const networkFailure = preflightFixture({
    identity: () => {
      throw new Error("fixture network error");
    },
  });
  expect(await networkFailure.run()).toMatchObject({ status: "unverified" });

  const partial = preflightFixture({
    identity: () =>
      Response.json({
        ...preflightIdentity,
        organization_slug: undefined,
        organization_queue_key: {},
      }),
  });
  expect(await partial.run()).toMatchObject({ status: "unverified" });
  expect(partial.reads).toContain(preflightScopePath);

  const unknownType = preflightFixture({
    identity: () =>
      Response.json({ ...preflightIdentity, token_type: "unknown" }),
  });
  expect(await unknownType.run()).toMatchObject({ status: "unverified" });
  expect(unknownType.reads).toContain(preflightScopePath);
});

test.each([403, 404])(
  "marks token scope HTTP %i as not verifiable",
  async (status) => {
    const { run } = preflightFixture({
      scope: () => new Response(null, { status }),
    });
    expect(await run()).toMatchObject({
      status: "unverified",
      warnings: expect.arrayContaining([
        expect.stringContaining(
          "could not verify the agent token’s restrictions",
        ),
      ]),
      warningDetails: [
        {
          code: "token-unverified",
          message: expect.stringContaining("first runner registration"),
        },
        {
          code: "token-unverified",
          message: expect.stringContaining(
            "could not verify the agent token’s restrictions",
          ),
        },
      ],
    });
  },
);

test("emits stable warningDetails codes aligned 1-to-1 with every preflight warning", async () => {
  const unverifiedIdentity = preflightFixture({
    identity: () => new Response(null, { status: 503 }),
    queue: () =>
      Response.json({ ...preflightQueueEntry, dispatch_paused: true }),
  });
  const unverifiedResult = await unverifiedIdentity.run();
  expect(unverifiedResult).toEqual({
    status: "unverified",
    warnings: [
      expect.stringContaining("first runner registration"),
      expect.stringContaining("dispatch is paused"),
      expect.stringContaining("could not verify the agent token’s identity"),
      expect.stringContaining(
        "could not verify the agent token’s restrictions",
      ),
    ],
    warningDetails: [
      {
        code: "token-unverified",
        message: expect.stringContaining("first runner registration"),
      },
      {
        code: "queue-dispatch-paused",
        message: expect.stringContaining("dispatch is paused"),
      },
      {
        code: "token-unverified",
        message: expect.stringContaining(
          "could not verify the agent token’s identity",
        ),
      },
      {
        code: "token-unverified",
        message: expect.stringContaining(
          "could not verify the agent token’s restrictions",
        ),
      },
    ],
  });
  if (unverifiedResult.status !== "rejected") {
    expect(
      unverifiedResult.warningDetails?.map(({ message }) => message),
    ).toEqual(unverifiedResult.warnings);
  }
});

test("queue scaling reads only matched, unpaused self-hosted queue metrics", async () => {
  const metrics = {
    timestamp: "2026-12-01T12:30:00Z",
    waitingJobsCount: 2,
    runningJobsCount: 1,
  };
  const node = {
    id: graphqlId,
    uuid: queueId,
    key: "ci-linux",
    hosted: false,
    dispatchPaused: false,
    metrics,
  };
  let current: unknown = node;
  await withFixture(
    async (request) => {
      if (request.method === "GET")
        return Response.json({
          id: queueId,
          graphql_id: graphqlId,
          key: node.key,
        });
      const body = (await request.json()) as {
        query: string;
        variables: unknown;
      };
      expect(body.variables).toEqual({ id: graphqlId });
      expect(body.query).toContain("waitingJobsCount");
      return Response.json({ data: { node: current } });
    },
    async (client) => {
      const read = () =>
        client.getQueueDemand({
          clusterId: firstId,
          queueId,
          queueKey: node.key,
        });
      expect(await read()).toEqual({
        at: Date.parse(metrics.timestamp),
        jobs: 3,
      });
      for (const change of [
        { dispatchPaused: true },
        { hosted: true },
        { uuid: firstId },
        { metrics: null },
        { metrics: { ...metrics, timestamp: "bad" } },
        { metrics: { ...metrics, runningJobsCount: -1 } },
      ]) {
        current = { ...node, ...change };
        await expect(read()).rejects.toMatchObject({
          kind: "invalid-response",
        });
      }
    },
  );
});

test("status aliases share one request and reject mismatched agent identities independently", async () => {
  let reads = 0;
  await withFixture(
    async (request) => {
      if (request.method === "GET") return Response.json(firstRegistration());
      reads++;
      const payload = (await request.json()) as {
        query: string;
        variables: unknown;
      };
      expect(payload.query).toContain("a1: agent(slug: $s1)");
      expect(payload.variables).toEqual({
        s0: organization + "/" + firstId,
        s1: organization + "/" + secondId,
      });
      return Response.json({
        data: { a0: graphqlAgent(), a1: graphqlAgent() },
      });
    },
    async (client) => {
      const first = await client.getAgent(firstId);
      const result = await client.getAgentStatuses([
        first,
        { ...first, id: secondId },
      ]);
      expect(result[0]?.paused).toBe(true);
      expect(result[1]).toBeNull();
      expect(reads).toBe(1);
    },
  );
});

test("lists and reads real Buildkite REST agent payloads without graphql_id and verifies GraphQL status and jobs", async () => {
  const derivedFirstGraphqlId = Buffer.from(
    `Agent---${firstId}`,
    "utf8",
  ).toString("base64");
  const derivedSecondGraphqlId = Buffer.from(
    `Agent---${secondId}`,
    "utf8",
  ).toString("base64");
  // Real Buildkite REST v2 agent responses omit graphql_id.
  const realisticFirst = {
    id: firstId,
    url: `${restOrigin}${agentsPath}/${firstId}`,
    web_url: `https://buildkite.com/organizations/${organization}/agents/${firstId}`,
    name: "ci-linux-01",
    connection_state: "connected",
    hostname: "pod-01",
    ip_address: "198.51.100.10",
    user_agent: "buildkite-agent/3.85.0.5000 (linux; amd64)",
    version: "3.85.0",
    creator: null,
    created_at: "2026-11-28T07:00:00Z",
    job: { id: jobId },
    last_job_finished_at: "2026-11-28T08:00:00Z",
    priority: null,
    meta_data: [
      "queue=ci-linux",
      "bunny-app-id=app-01",
      "bunny-pod-id=pod-01",
      "bunny-region=R1",
      "runner-release=0.1.0-pilot.1",
    ],
    queue: "ci-linux",
  };
  const realisticSecond = {
    ...realisticFirst,
    id: secondId,
    graphql_id: null,
    name: "ci-linux-02",
    connection_state: "disconnected",
    job: null,
    meta_data: ["queue=ci-linux", "bunny-app-id=app-02", "bunny-pod-id=pod-02"],
  };

  await withFixture(
    async (request) => {
      const url = new URL(request.url);
      if (request.method === "GET") {
        if (url.pathname === agentsPath) return Response.json([realisticFirst]);
        if (url.pathname === `${agentsPath}/${firstId}`)
          return Response.json(realisticFirst);
        if (url.pathname === `${agentsPath}/${secondId}`)
          return Response.json(realisticSecond);
        return new Response(null, { status: 404 });
      }
      const payload = (await request.json()) as {
        query: string;
        variables: Record<string, string>;
      };
      if (payload.query.includes("AgentAnalyticsJobs")) {
        return Response.json({
          data: {
            agent: {
              id: derivedFirstGraphqlId,
              uuid: firstId,
              connectedAt: "2026-11-28T07:00:00Z",
              jobs: { pageInfo: { hasNextPage: false }, edges: [] },
            },
          },
        });
      }
      if (payload.query.includes("AgentStatuses")) {
        return Response.json({
          data: {
            a0: {
              ...graphqlAgent(),
              id: derivedFirstGraphqlId,
              uuid: firstId,
              isRunningJob: true,
              job: { uuid: jobId },
              paused: false,
              pausedAt: null,
              pausedNote: null,
              pausedTimeoutInMinutes: null,
            },
            a1: {
              ...graphqlAgent(),
              id: derivedSecondGraphqlId,
              uuid: secondId,
              connectionState: "DISCONNECTED",
              isRunningJob: false,
              job: null,
              paused: false,
              pausedAt: null,
              pausedNote: null,
              pausedTimeoutInMinutes: null,
            },
          },
        });
      }
      return Response.json({
        data: {
          agent: {
            ...graphqlAgent(),
            id: derivedFirstGraphqlId,
            uuid: firstId,
            isRunningJob: true,
            job: { uuid: jobId },
            paused: false,
            pausedAt: null,
            pausedNote: null,
            pausedTimeoutInMinutes: null,
          },
        },
      });
    },
    async (client) => {
      const listed = await client.listAgents(queueId);
      expect(listed).toEqual([
        {
          id: firstId,
          graphqlId: derivedFirstGraphqlId,
          name: "ci-linux-01",
          queue: "ci-linux",
          connectionState: "connected",
          bunnyAppId: "app-01",
          bunnyPodId: "pod-01",
          bunnyRegion: "R1",
          runnerRelease: "0.1.0-pilot.1",
          jobId,
          lastJobFinishedAt: "2026-11-28T08:00:00Z",
        },
      ]);

      const single = await client.getAgent(firstId);
      expect(single.graphqlId).toBe(derivedFirstGraphqlId);

      const reconciled = await client.reconcileAgents(queueId, [
        firstId,
        secondId,
      ]);
      expect(reconciled.listed).toHaveLength(1);
      expect(reconciled.directlyChecked.get(secondId)).toMatchObject({
        id: secondId,
        graphqlId: derivedSecondGraphqlId,
        connectionState: "disconnected",
      });

      const status = await client.getAgentStatus(single);
      expect(status).toMatchObject({
        connectionState: "connected",
        activity: { kind: "busy", jobId },
        paused: false,
      });

      const batch = await client.getAgentStatuses([
        single,
        reconciled.directlyChecked.get(secondId)!,
      ]);
      expect(batch[0]).toMatchObject({
        connectionState: "connected",
        activity: { kind: "busy", jobId },
      });
      expect(batch[1]).toMatchObject({
        connectionState: "disconnected",
        activity: { kind: "offline" },
      });

      const jobs = await client.getAgentJobs(single);
      expect(jobs).toEqual({
        connectedAt: Date.parse("2026-11-28T07:00:00Z"),
        complete: true,
        jobs: [],
      });
    },
  );
});

test.each([
  ["empty string", ""],
  ["whitespace", "   "],
  ["number", 123],
  ["object", { id: "x" }],
] as const)(
  "rejects malformed non-null graphql_id (%s) in REST agent payloads",
  async (_label, badGraphqlId) => {
    await withFixture(
      () =>
        Response.json([{ ...firstRegistration(), graphql_id: badGraphqlId }]),
      async (client) => {
        await expect(client.listAgents(queueId)).rejects.toMatchObject({
          kind: "invalid-response",
        });
      },
    );
  },
);

test("rejects GraphQL status whose global ID does not match the derived Relay agent ID", async () => {
  const { graphql_id: _omitted, ...withoutGraphqlId } = firstRegistration();
  await withFixture(
    (request) => {
      if (request.method === "GET") return Response.json(withoutGraphqlId);
      return Response.json({
        data: {
          agent: {
            ...graphqlAgent(),
            id: Buffer.from(`Agent---${secondId}`, "utf8").toString("base64"),
            uuid: firstId,
          },
        },
      });
    },
    async (client) => {
      const registration = await client.getAgent(firstId);
      await expect(client.getAgentStatus(registration)).rejects.toMatchObject({
        kind: "invalid-response",
      });
    },
  );
});

test("listAgents respects AbortSignal and first-page timeout budget", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const client = new BuildkiteReadClient({
    organization,
    token,
    fetch: (_url, init) => {
      started.resolve();
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            aborted.resolve();
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    },
  });

  const pending = client.listAgents(queueId, controller.signal);
  await started.promise;
  controller.abort();
  await aborted.promise;
  await expect(pending).rejects.toMatchObject({ kind: "unavailable" });

  // First-page timeout budget aborts a stalled page 1 promptly.
  const t0 = performance.now();
  await expect(
    client.listAgents(queueId, { firstPageTimeoutMs: 60, totalBudgetMs: 120 }),
  ).rejects.toMatchObject({ kind: "unavailable" });
  expect(performance.now() - t0).toBeLessThan(500);
});

test("listAgents stops at interactive maxPages and continues remaining pages in background", async () => {
  const bgDone =
    Promise.withResolvers<
      Awaited<ReturnType<BuildkiteReadClient["listAgents"]>>
    >();
  const pagesSeen: string[] = [];
  await withFixture(
    (request) => {
      const page = new URL(request.url).searchParams.get("page") ?? "1";
      pagesSeen.push(page);
      if (page === "1") {
        return Response.json([firstRegistration()], {
          headers: { Link: `<${restOrigin}${agentsPath}?page=2>; rel="next"` },
        });
      }
      return Response.json([
        { ...firstRegistration(), id: secondId, name: "ci-linux-02" },
      ]);
    },
    async (client) => {
      const interactive = await client.listAgents(queueId, {
        maxPages: 1,
        onBackgroundComplete: (all) => bgDone.resolve(all),
      });
      expect(interactive.map(({ id }) => id)).toEqual([firstId]);
      const background = await bgDone.promise;
      expect(background.map(({ id }) => id)).toEqual([firstId, secondId]);
    },
  );
  expect(pagesSeen).toEqual(["1", "2"]);
});

test("listAgents defaults to complete pagination for control-loop/engine callers without opt-in interactive budgets", async () => {
  const totalPages = 7;
  const pagesSeen: number[] = [];
  await withFixture(
    (request) => {
      const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
      pagesSeen.push(page);
      const id = `00000000-0000-4000-8000-${String(page).padStart(12, "0")}`;
      const headers: Record<string, string> =
        page < totalPages
          ? {
              Link: `<${restOrigin}${agentsPath}?page=${page + 1}>; rel="next"`,
            }
          : {};
      return Response.json(
        [{ ...firstRegistration(), id, name: `ci-linux-${page}` }],
        { headers },
      );
    },
    async (client) => {
      const all = await client.listAgents(queueId);
      expect(all).toHaveLength(totalPages);
    },
  );
  expect(pagesSeen).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

async function withWriteFixture(
  handler: (request: Request) => Response | Promise<Response>,
  exercise: (client: BuildkiteWriteClient) => Promise<void>,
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
    await exercise(new BuildkiteWriteClient({ organization, token, fetch }));
  } finally {
    await server.stop(true);
  }
}

function liveJob(
  id: string,
  state: string,
  fields: Record<string, unknown> = {},
) {
  return {
    id: `Job---${id.slice(-3)}`,
    uuid: id,
    label: null,
    state,
    passed: false,
    softFailed: false,
    exitStatus: null,
    url: null,
    agentQueryRules: ["queue=ci-linux"],
    clusterQueue: { key: "ci-linux", uuid: liveQueueId },
    runnableAt: null,
    createdAt: null,
    startedAt: null,
    finishedAt: null,
    canceledAt: null,
    priority: { number: 0 },
    step: null,
    agent: null,
    build: {
      uuid: "00000000-0000-4000-8000-000000000101",
      number: 42,
      url: "https://buildkite.com/runner-pilot/app/builds/42",
      state: "RUNNING",
    },
    pipeline: {
      slug: "app",
      name: "App CI",
      repository: { url: "https://token-secret@github.com/acme/app.git" },
    },
    ...fields,
  };
}

const liveQueueId = "00000000-0000-4000-8000-000000000302";
const liveQueues = [
  { clusterId: "00000000-0000-4000-8000-000000000301", queueId: liveQueueId },
];
const liveQueueGraphqlId = "ClusterQueue---302";

/** Answer the cluster queue lookup that scopes live job reads. */
function withLiveFixture(
  handler: (request: Request) => Response | Promise<Response>,
  exercise: (client: BuildkiteReadClient) => Promise<void>,
  meter?: ApiMeter,
) {
  return withFixture(
    async (request) => {
      const { query } = (await request.clone().json()) as { query: string };
      if (!query.includes("LiveJobQueues")) return handler(request);
      return Response.json({
        data: {
          organization: {
            cluster: {
              queues: {
                edges: [
                  {
                    node: {
                      id: liveQueueGraphqlId,
                      uuid: liveQueueId,
                    },
                  },
                ],
              },
            },
          },
        },
      });
    },
    exercise,
    meter,
  );
}

function liveJobsPage(
  nodes: unknown[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = {
    hasNextPage: false,
    endCursor: null,
  },
) {
  return Response.json({
    data: {
      organization: {
        jobs: { pageInfo, edges: nodes.map((node) => ({ node })) },
      },
    },
  });
}

test("listLiveJobs reads running, waiting and recent failed jobs over GraphQL instead of the REST builds list", async () => {
  const runningId = "00000000-0000-4000-8000-000000000201";
  const waitLowId = "00000000-0000-4000-8000-000000000202";
  const waitHighId = "00000000-0000-4000-8000-000000000203";
  const failedId = "00000000-0000-4000-8000-000000000204";
  const canceledId = "00000000-0000-4000-8000-000000000205";
  const passedId = "00000000-0000-4000-8000-000000000206";
  const laterPassedId = "00000000-0000-4000-8000-000000000207";
  const requests: string[] = [];
  const observations: string[] = [];

  await withLiveFixture(
    async (request) => {
      const url = new URL(request.url);
      requests.push(
        `${request.method} ${request.headers.get("X-Fixture-Origin")}${url.pathname}`,
      );
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      expect(variables).toEqual({
        slug: organization,
        queues: [liveQueueGraphqlId],
        first: query.includes("passed: false") ? 30 : 100,
      });
      expect(query).toContain("type: [COMMAND]");
      expect(query).toContain("clusterQueue { key uuid }");
      if (query.includes("state: [RUNNING]")) {
        return liveJobsPage([
          liveJob(runningId, "RUNNING", {
            label: ":test_tube: Unit tests",
            url: `https://buildkite.com/runner-pilot/app/builds/42#${runningId}`,
            agentQueryRules: ["arch=amd64"],
            runnableAt: "2026-12-15T10:00:00Z",
            startedAt: "2026-12-15T10:00:10Z",
            agent: { uuid: firstId, name: "ci-linux-01" },
            step: { key: "unit" },
          }),
        ]);
      }
      if (
        query.includes(
          "state: [SCHEDULED, LIMITED, ASSIGNED, ACCEPTED, WAITING]",
        )
      ) {
        return liveJobsPage([
          liveJob(waitLowId, "SCHEDULED", {
            agentQueryRules: [],
            label: "Lint",
            runnableAt: "2026-12-15T10:01:00Z",
          }),
          liveJob(waitHighId, "SCHEDULED", {
            clusterQueue: null, // Fall back to the explicit queue rule.
            label: "Deploy preview",
            priority: { number: 10 },
            runnableAt: "2026-12-15T10:02:00Z",
          }),
        ]);
      }
      expect(query).toContain("passed: false");
      // Only finished jobs read how they ended.
      expect(query).toContain("signal signalReason");
      expect(query).toContain("canceledBy { name }");
      return liveJobsPage([
        liveJob(failedId, "FINISHED", {
          agentQueryRules: [],
          label: "Integration",
          exitStatus: "137",
          signal: "SIGKILL",
          signalReason: null,
          finishedAt: "2026-12-15T09:50:00Z",
          build: {
            uuid: "00000000-0000-4000-8000-000000000102",
            number: 41,
            url: "https://buildkite.com/runner-pilot/app/builds/41",
            state: "FAILED",
          },
          pipeline: {
            slug: "app",
            name: "App CI",
            repository: { url: "git@github.com:acme/app.git" },
          },
        }),
        liveJob(canceledId, "CANCELED", {
          label: "E2E",
          canceledAt: "2026-12-15T09:55:00Z",
          signal: "SIGTERM",
          signalReason: "CANCEL",
          build: {
            ...liveJob(canceledId, "").build,
            state: "CANCELED",
            canceledBy: { name: "Example User" },
          },
        }),
        liveJob(passedId, "FINISHED", { passed: true }),
        // A failure whose build passed after a retry isn't a recent failure.
        liveJob(laterPassedId, "FINISHED", {
          finishedAt: "2026-12-15T09:58:00Z",
          build: { ...liveJob(laterPassedId, "").build, state: "PASSED" },
        }),
      ]);
    },
    async (client) => {
      const snapshot = await client.listLiveJobs({ queues: liveQueues });
      expect(snapshot.running).toHaveLength(1);
      expect(snapshot.running[0]).toMatchObject({
        id: runningId,
        graphqlId: "Job---201",
        buildId: "00000000-0000-4000-8000-000000000101",
        buildNumber: 42,
        pipelineSlug: "app",
        pipelineName: "App CI",
        repository: "acme/app",
        label: ":test_tube: Unit tests",
        state: "running",
        queue: "ci-linux",
        queueId: liveQueueId,
        agentQueryRules: ["arch=amd64"],
        agentId: firstId,
        agentName: "ci-linux-01",
        queuedAt: Date.parse("2026-12-15T10:00:00Z"),
        startedAt: Date.parse("2026-12-15T10:00:10Z"),
        stepKey: "unit",
        webUrl: `https://buildkite.com/runner-pilot/app/builds/42#${runningId}`,
      });
      expect(snapshot.running[0]).not.toHaveProperty("acquisitionOrder");
      expect(
        snapshot.waiting.map((job) => [job.id, job.priority, job.webUrl]),
      ).toEqual([
        [
          waitHighId,
          10,
          `https://buildkite.com/runner-pilot/app/builds/42#${waitHighId}`,
        ],
        [
          waitLowId,
          0,
          `https://buildkite.com/runner-pilot/app/builds/42#${waitLowId}`,
        ],
      ]);
      expect(snapshot.waiting.map((job) => job.queue)).toEqual([
        "ci-linux",
        "ci-linux",
      ]);
      expect(snapshot.waiting.map((job) => job.queueId)).toEqual([
        undefined,
        liveQueueId,
      ]);
      expect(snapshot.recentFailed[1]).toMatchObject({
        queue: "ci-linux",
        queueId: liveQueueId,
      });
      expect(snapshot.waiting.map((job) => job.acquisitionOrder)).toEqual([
        2, 1,
      ]);
      expect(
        snapshot.recentFailed.map((j) => ({
          id: j.id,
          state: j.state,
          reason: j.failureReason,
          signal: j.signal,
          signalReason: j.signalReason,
          canceledBy: j.canceledBy,
        })),
      ).toEqual([
        {
          id: canceledId,
          state: "canceled",
          reason: "Canceled",
          signal: "SIGTERM",
          signalReason: "cancel",
          canceledBy: "Example User",
        },
        {
          id: failedId,
          state: "failed",
          reason: "Exited with status 137 (killed / out of memory)",
          signal: "SIGKILL",
          signalReason: null,
          canceledBy: null,
        },
      ]);
      expect(snapshot.running[0]).toMatchObject({
        signal: null,
        signalReason: null,
        canceledBy: null,
      });
    },
    (purpose, api = "REST") =>
      () => {
        observations.push(`${purpose}/${api}`);
      },
  );
  expect(requests).toEqual(
    Array.from({ length: 3 }, () => `POST ${graphQLOrigin}/v1`),
  );
  // One more request finds the cluster queue's GraphQL ID.
  expect(observations).toEqual(Array.from({ length: 4 }, () => "jobs/GraphQL"));
});

test("listLiveJobs resolves queue labels without making unsupported jobs acquirable", async () => {
  const jobs = [
    liveJob(firstId, "SCHEDULED", {
      agentQueryRules: ["queue=ci-linux", "arch=arm64"],
    }),
    liveJob(secondId, "SCHEDULED", { agentQueryRules: ["queue=*"] }),
    liveJob(jobId, "SCHEDULED", { agentQueryRules: ["queue=other"] }),
    liveJob(canceledJobId, "SCHEDULED", {
      agentQueryRules: [],
      clusterQueue: null,
    }),
  ];
  await withLiveFixture(
    async (request) =>
      liveJobsPage((await request.text()).includes("SCHEDULED") ? jobs : []),
    async (client) => {
      const { waiting } = await client.listLiveJobs({ queues: liveQueues });
      expect(waiting.map((job) => job.queue)).toEqual([
        "ci-linux",
        "ci-linux",
        "ci-linux",
        null,
      ]);
      for (const job of waiting)
        expect(job).not.toHaveProperty("acquisitionOrder");
    },
  );
});

function queueEdge(id: string, uuid: string) {
  return { node: { id, uuid } };
}

test("listLiveJobs reads only the pools' cluster queues and looks up their GraphQL IDs once", async () => {
  const lookups: unknown[] = [];
  const scopes: unknown[] = [];
  await withFixture(
    async (request) => {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (!query.includes("LiveJobQueues")) {
        scopes.push(variables.queues);
        return liveJobsPage([]);
      }
      lookups.push(variables.cluster);
      return Response.json({
        data: {
          organization: {
            cluster: {
              queues: {
                edges: [
                  queueEdge("ClusterQueue---other", firstId),
                  queueEdge(liveQueueGraphqlId, liveQueueId.toUpperCase()),
                ],
              },
            },
          },
        },
      });
    },
    async (client) => {
      // Without pools there is nothing to ask Buildkite.
      expect(await client.listLiveJobs({ queues: [] })).toEqual({
        running: [],
        waiting: [],
        recentFailed: [],
      });
      expect(lookups).toEqual([]);
      await client.listLiveJobs({ queues: liveQueues, force: true });
      await client.listLiveJobs({ queues: liveQueues, force: true });
    },
  );
  expect(lookups).toEqual([liveQueues[0]?.clusterId]);
  expect(scopes).toEqual(Array.from({ length: 6 }, () => [liveQueueGraphqlId]));
});

test("listLiveJobs reports a token that can't use GraphQL or see the organization", async () => {
  const cases = [
    [() => new Response(null, { status: 403 }), "forbidden"],
    [() => new Response(null, { status: 401 }), "unauthorized"],
    [() => Response.json({ data: { organization: null } }), "not-found"],
    [
      () => Response.json({ errors: [{ message: "Field doesn't exist" }] }),
      "invalid-response",
    ],
  ] as const;
  await Promise.all(
    cases.map(([response, kind]) =>
      withFixture(response, async (client) => {
        await expect(
          client.listLiveJobs({ queues: liveQueues }),
        ).rejects.toMatchObject({ kind });
      }),
    ),
  );
});

function at(time: string) {
  setSystemTime(new Date(`2026-12-15T${time}Z`));
}

test("listLiveJobs reuses recent failures for a minute and waits near the GraphQL quota reserve unless forced", async () => {
  const failedId = "00000000-0000-4000-8000-000000000208";
  const reads: string[] = [];
  let remaining = "4900";
  try {
    at("10:00:00");
    await withLiveFixture(
      async (request) => {
        const { query } = (await request.json()) as { query: string };
        const failed = query.includes("passed: false");
        reads.push(
          failed
            ? "failed"
            : query.includes("state: [RUNNING]")
              ? "running"
              : "waiting",
        );
        const page = await liveJobsPage(
          failed
            ? [
                liveJob(failedId, "FINISHED", {
                  build: { ...liveJob(failedId, "").build, state: "FAILED" },
                }),
              ]
            : [],
        ).json();
        return Response.json(page, {
          headers: {
            "RateLimit-User-Remaining": remaining,
            "RateLimit-User-Reset": "120",
          },
        });
      },
      async (client) => {
        const failedReads = () => reads.filter((r) => r === "failed").length;
        const failedIds = async (force = false) =>
          (
            await client.listLiveJobs({ queues: liveQueues, force })
          ).recentFailed.map((j) => j.id);

        expect(await failedIds()).toEqual([failedId]);
        at("10:00:59");
        expect(await failedIds()).toEqual([failedId]);
        expect(failedReads()).toBe(1);
        at("10:01:00");
        await client.listLiveJobs({ queues: liveQueues });
        expect(failedReads()).toBe(2);

        // This read leaves 1,000 points, inside the reserve kept for scaling.
        remaining = "1000";
        await client.listLiveJobs({ queues: liveQueues });
        const sent = reads.length;
        const waiting = client.listLiveJobs({ queues: liveQueues });
        await expect(waiting).rejects.toMatchObject({ kind: "rate-limited" });
        const { retryAfterMs } = (await waiting.catch((e: unknown) => e)) as {
          retryAfterMs: number;
        };
        expect(retryAfterMs).toBeGreaterThan(110_000);
        expect(retryAfterMs).toBeLessThanOrEqual(120_000);
        expect(reads).toHaveLength(sent);

        // A job action still reads everything, recent failures included.
        expect(await failedIds(true)).toEqual([failedId]);
        expect(reads.slice(sent).toSorted()).toEqual([
          "failed",
          "running",
          "waiting",
        ]);

        at("10:03:01");
        remaining = "4900";
        await client.listLiveJobs({ queues: liveQueues });
        expect(reads).toHaveLength(sent + 6);
      },
    );
  } finally {
    setSystemTime();
  }
});

test("reprioritizeJob succeeds in place, signals unsupported-in-place, and falls back to cancel+requeue when allowed", async () => {
  const newJobId = "00000000-0000-4000-8000-000000000399";
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let inPlaceSupported = true;

  await withWriteFixture(
    async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      const body = text ? JSON.parse(text) : null;
      calls.push({ method: request.method, path: url.pathname, body });

      if (url.pathname.endsWith("/priority")) {
        if (inPlaceSupported)
          return Response.json({
            id: jobId,
            priority: (body as { priority: number }).priority,
          });
        return Response.json({ message: "Not supported" }, { status: 404 });
      }
      if (url.pathname.endsWith("/cancel")) {
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith("/retry")) {
        return Response.json({
          id: newJobId,
          web_url: `https://buildkite.com/runner-pilot/app/builds/42#${newJobId}`,
        });
      }
      return new Response("unexpected", { status: 500 });
    },
    async (client) => {
      const inPlace = await client.reprioritizeJob({
        pipelineSlug: "app",
        buildNumber: 42,
        jobId,
        priority: 25,
      });
      expect(inPlace).toEqual({
        status: "reprioritized",
        priority: 25,
        fallbackUsed: false,
      });

      inPlaceSupported = false;
      const needsConfirm = await client.reprioritizeJob({
        pipelineSlug: "app",
        buildNumber: 42,
        jobId,
        priority: 50,
      });
      expect(needsConfirm).toMatchObject({
        status: "unsupported-in-place",
        priority: 50,
        fallbackUsed: false,
      });

      const fallback = await client.reprioritizeJob({
        pipelineSlug: "app",
        buildNumber: 42,
        jobId,
        priority: 50,
        allowFallback: true,
      });
      expect(fallback).toEqual({
        status: "reprioritized",
        priority: 50,
        fallbackUsed: true,
        newJobId,
        newJobUrl: `https://buildkite.com/runner-pilot/app/builds/42#${newJobId}`,
      });
    },
  );

  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
    `PUT /v2/organizations/${organization}/pipelines/app/builds/42/jobs/${jobId}/priority`,
    `PUT /v2/organizations/${organization}/pipelines/app/builds/42/jobs/${jobId}/priority`,
    `PUT /v2/organizations/${organization}/pipelines/app/builds/42/jobs/${jobId}/priority`,
    `PUT /v2/organizations/${organization}/pipelines/app/builds/42/jobs/${jobId}/cancel`,
    `PUT /v2/organizations/${organization}/pipelines/app/builds/42/jobs/${jobId}/retry`,
  ]);
  expect(calls.at(-1)?.body).toEqual({ priority: 50 });
});

test("cancelJob falls back to GraphQL mutation when REST cancel returns 404", async () => {
  const seen: string[] = [];
  await withWriteFixture(
    async (request) => {
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname}`);
      if (url.pathname.endsWith("/cancel"))
        return new Response(null, { status: 404 });
      if (url.pathname === "/v1") {
        return Response.json({
          data: {
            jobTypeCommandCancel: {
              jobTypeCommand: { uuid: jobId, state: "CANCELED" },
            },
          },
        });
      }
      return new Response(null, { status: 500 });
    },
    async (client) => {
      await client.cancelJob({
        pipelineSlug: "app",
        buildNumber: 7,
        jobId,
        graphqlId: "Job---gql",
      });
    },
  );
  expect(seen).toEqual([
    `PUT /v2/organizations/${organization}/pipelines/app/builds/7/jobs/${jobId}/cancel`,
    "POST /v1",
  ]);
});

test("retryJob and retryFailedJobsInBuild support normal and high priority retries", async () => {
  const secondJob = "00000000-0000-4000-8000-000000000402";
  const retriedA = "00000000-0000-4000-8000-000000000501";
  const retriedB = "00000000-0000-4000-8000-000000000502";
  const bodies: unknown[] = [];

  await withWriteFixture(
    async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      bodies.push(text ? JSON.parse(text) : null);
      if (url.pathname.includes(jobId)) {
        return Response.json({
          id: retriedA,
          web_url: `https://buildkite.com/runner-pilot/app/builds/9#${retriedA}`,
        });
      }
      if (url.pathname.includes(secondJob)) {
        return Response.json({
          id: retriedB,
          web_url: `https://buildkite.com/runner-pilot/app/builds/9#${retriedB}`,
        });
      }
      return new Response(null, { status: 404 });
    },
    async (client) => {
      const single = await client.retryJob({
        pipelineSlug: "app",
        buildNumber: 9,
        jobId,
        highPriority: true,
      });
      expect(single).toEqual({
        jobId: retriedA,
        originalJobId: jobId,
        buildNumber: 9,
        pipelineSlug: "app",
        webUrl: `https://buildkite.com/runner-pilot/app/builds/9#${retriedA}`,
        priority: 100,
        highPriority: true,
      });

      const batch = await client.retryFailedJobsInBuild({
        pipelineSlug: "app",
        buildNumber: 9,
        jobIds: [jobId, secondJob],
        highPriority: false,
      });
      expect(batch.retried.map((r) => r.jobId)).toEqual([retriedA, retriedB]);
      expect(batch.failed).toEqual([]);
    },
  );

  expect(bodies).toEqual([{ priority: 100 }, null, null]);
});

test("listLiveJobs follows GraphQL cursors to find the oldest waiting job", async () => {
  const newerJob = "00000000-0000-4000-8000-000000000701";
  const oldestJob = "00000000-0000-4000-8000-000000000702";
  const cursors: unknown[] = [];

  await withLiveFixture(
    async (request) => {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (!query.includes("SCHEDULED")) return liveJobsPage([]);
      cursors.push(variables.after);
      if (variables.after === undefined) {
        return liveJobsPage(
          [
            liveJob(newerJob, "SCHEDULED", {
              runnableAt: "2026-12-15T10:10:00Z",
            }),
          ],
          { hasNextPage: true, endCursor: "cursor-1" },
        );
      }
      return liveJobsPage([
        liveJob(oldestJob, "SCHEDULED", {
          runnableAt: "2026-12-15T09:00:00Z",
        }),
      ]);
    },
    async (client) => {
      const snapshot = await client.listLiveJobs({ queues: liveQueues });
      expect(cursors).toEqual([undefined, "cursor-1"]);
      expect(snapshot.waiting.map((j) => j.id)).toEqual([oldestJob, newerJob]);
    },
  );
});

test("reprioritizeJob returns structured requeue-failed status when fallback cancel succeeds but retry fails", async () => {
  await withWriteFixture(
    (request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/priority"))
        return Response.json({ message: "Not found" }, { status: 404 });
      if (url.pathname.endsWith("/cancel"))
        return new Response(null, { status: 204 });
      if (url.pathname.endsWith("/retry"))
        return Response.json({ message: "Unprocessable" }, { status: 422 });
      return new Response(null, { status: 500 });
    },
    async (client) => {
      const result = await client.reprioritizeJob({
        pipelineSlug: "app",
        buildNumber: 42,
        jobId,
        priority: 20,
        allowFallback: true,
      });
      expect(result).toEqual({
        status: "requeue-failed",
        priority: 20,
        fallbackUsed: true,
        canceled: true,
        reason: "conflict",
      });
    },
  );
});

test("API usage counts each attempted request, including retries, GraphQL errors and writes, with each error's cause", async () => {
  const observations: string[] = [];
  const responses = [
    new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
    new Response(null, { status: 503, headers: { "Retry-After": "0" } }),
    Response.json([]),
    Response.json({ errors: [{ message: "failed" }] }),
    new Response(null, { status: 204 }),
    Response.json({ id: queueId, graphql_id: graphqlId, key: "ci-linux" }),
    Response.json({
      data: {
        node: {
          id: graphqlId,
          uuid: queueId,
          key: "ci-linux",
          hosted: false,
          dispatchPaused: false,
          useGithubAppToken: true,
        },
      },
    }),
  ];
  const options = {
    token,
    organization,
    fetch: async () => responses.shift()!,
    meter:
      (purpose: string, api = "REST") =>
      (outcome: string, _headers?: Headers, cause?: string) => {
        observations.push(
          [purpose, api, outcome, ...(cause ? [cause] : [])].join("/"),
        );
      },
  };
  const client = new BuildkiteReadClient(options);
  expect(await client.listAgents(queueId)).toEqual([]);
  await expect(
    client.getAgentJobs({ id: firstId, graphqlId }),
  ).rejects.toThrow();
  await new BuildkiteWriteClient(options).resumeAgent(firstId);
  await client.getQueueSetup(firstId, queueId);
  expect(responses).toHaveLength(0);
  expect(observations).toEqual([
    "fleet/REST/rate-limited",
    "fleet/REST/error/HTTP 503",
    "fleet/REST/success",
    "analytics/GraphQL/error/GraphQL error",
    "scaling/REST/success",
    "setup/REST/success",
    "setup/GraphQL/success",
  ]);
});

// An error only on the optional cancel actor nulls that field under the
// GraphQL spec. Every other error keeps failing the read.
const actorError = (path: (string | number)[]) => ({
  message: "Not authorized to read this user",
  path,
});
const unrelatedError = {
  message: "Field error",
  path: ["agent", "jobs", "edges", 0, "node", "pipeline"],
};

function canceledAgentJobs(errors: unknown[]) {
  const startedAt = "2026-11-28T08:01:00Z";
  return Response.json({
    data: {
      agent: {
        id: graphqlId,
        uuid: firstId,
        connectedAt: startedAt,
        jobs: {
          pageInfo: { hasNextPage: false },
          edges: [
            {
              node: {
                uuid: canceledJobId,
                agent: { uuid: firstId },
                runnableAt: startedAt,
                startedAt,
                finishedAt: null,
                canceledAt: "2026-11-28T08:03:00Z",
                state: "CANCELED",
                passed: false,
                softFailed: false,
                label: "Unit tests",
                url: "https://buildkite.com/org/app/builds/7#" + canceledJobId,
                exitStatus: "-1",
                signal: "SIGTERM",
                signalReason: "CANCEL",
                step: null,
                build: {
                  number: 7,
                  uuid: secondId,
                  branch: "main",
                  canceledBy: null,
                },
                pipeline: { name: "App CI", slug: "app", repository: null },
              },
            },
          ],
        },
      },
    },
    errors,
  });
}

test("a GraphQL error only on the build's cancel actor keeps the agent's jobs without an actor", async () => {
  const path = ["agent", "jobs", "edges", 0, "node", "build", "canceledBy"];
  const responses = [
    [actorError(path)],
    [actorError(path), actorError([...path, "name"])],
  ].map((errors) =>
    withFixture(
      () => canceledAgentJobs(errors),
      async (client) => {
        const { jobs } = await client.getAgentJobs({ id: firstId, graphqlId });
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({
          id: canceledJobId,
          outcome: "canceled",
          signal: "SIGTERM",
          signalReason: "cancel",
          canceledBy: null,
        });
      },
    ),
  );
  await Promise.all(responses);
});

test("any other GraphQL error still fails the agent jobs read", async () => {
  const actor = actorError([
    "agent",
    "jobs",
    "edges",
    0,
    "node",
    "build",
    "canceledBy",
  ]);
  const responses = [
    [unrelatedError],
    [actor, unrelatedError],
    [{ message: "Field 'canceledBy' doesn't exist on type 'Build'" }],
    [{ message: "Bad path", path: "canceledBy" }],
    [],
  ].map((errors) =>
    withFixture(
      () => canceledAgentJobs(errors),
      async (client) => {
        await expect(
          client.getAgentJobs({ id: firstId, graphqlId }),
        ).rejects.toThrow("invalid-response");
      },
    ),
  );
  await Promise.all(responses);
});

test("a GraphQL error only on the cancel actor keeps recent failures, and any other error leaves them empty", async () => {
  const canceledId = "00000000-0000-4000-8000-000000000208";
  const node = liveJob(canceledId, "CANCELED", {
    label: "E2E",
    canceledAt: "2026-12-15T09:55:00Z",
    signal: "SIGTERM",
    signalReason: "CANCEL",
    build: {
      ...liveJob(canceledId, "").build,
      state: "CANCELED",
      canceledBy: null,
    },
  });
  const read = async (errors: unknown[]) => {
    let failed: BuildkiteLiveJob[] = [];
    await withLiveFixture(
      async (request) => {
        const { query } = (await request.json()) as { query: string };
        if (!query.includes("passed: false")) return liveJobsPage([]);
        return Response.json({
          data: {
            organization: {
              jobs: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [{ node }],
              },
            },
          },
          errors,
        });
      },
      async (client) => {
        failed = (await client.listLiveJobs({ queues: liveQueues }))
          .recentFailed;
      },
    );
    return failed;
  };
  const path = ["organization", "jobs", "edges", 0, "node", "build"];
  const kept = await read([actorError([...path, "canceledBy"])]);
  expect(kept.map((job) => [job.id, job.state, job.canceledBy])).toEqual([
    [canceledId, "canceled", null],
  ]);
  expect(await read([{ message: "Field error", path }])).toEqual([]);
  expect(
    await read([actorError([...path, "canceledBy"]), { message: "Other" }]),
  ).toEqual([]);
});

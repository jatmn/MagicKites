import { invalidWrite, ProviderError, ProviderWriteError, readProviderJson, readProviderResponse, sendProviderWrite, type ProviderFetch } from "./http.ts";

const restOrigin = "https://api.buildkite.com";
const graphQLEndpoint = "https://graphql.buildkite.com/v1";
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxListPages = 100;
const pageSize = 100;

// A slug scopes the lookup to the configured organization. The returned IDs
// must also agree with the registration observed through the REST API.
const agentStatusQuery = `query AgentStatus($slug: ID!) {
  agent(slug: $slug) {
    id
    uuid
    connectionState
    paused
    pausedAt
    pausedNote
    pausedTimeoutInMinutes
    isRunningJob
    job {
      ... on JobInterface { uuid }
    }
  }
}`;

const agentJobsQuery = `query AgentAnalyticsJobs($slug: ID!) {
  agent(slug: $slug) {
    id
    uuid
    connectedAt
    jobs(first: 25, type: [COMMAND]) {
      pageInfo { hasNextPage }
      edges {
        node {
          ... on JobTypeCommand {
            uuid agent { uuid } runnableAt startedAt finishedAt canceledAt state passed softFailed
          }
        }
      }
    }
  }
}`;

export interface BuildkiteJobFact {
  id: string;
  runnableAt: number | null;
  startedAt: number;
  finishedAt: number;
  outcome: "passed" | "failed" | "soft-failed" | "timed-out" | "canceled";
}

export interface BuildkiteAgentJobs {
  connectedAt: number | null;
  jobs: BuildkiteJobFact[];
  /** This page represents the whole connection, so absence is usable evidence. */
  complete: boolean;
}

export type ConnectionState =
  | "never_connected"
  | "connected"
  | "disconnected"
  | "stopping"
  | "stopped"
  | "lost"
  | "unknown";

export interface BuildkiteRegistration {
  id: string;
  graphqlId: string;
  name: string;
  queue: string | null;
  connectionState: ConnectionState;
  bunnyAppId: string | null;
  bunnyPodId: string | null;
  bunnyRegion: string | null;
  runnerRelease: string | null;
  /** Best-effort REST field. GraphQL supplies the explicit job-running state. */
  jobId: string | null;
  lastJobFinishedAt: string | null;
}

export type BuildkiteActivity =
  | { kind: "busy"; jobId: string | null }
  | { kind: "idle" }
  | { kind: "offline" }
  | { kind: "unknown" };

export interface BuildkiteAgentStatus {
  connectionState: ConnectionState;
  activity: BuildkiteActivity;
  paused: boolean;
  pausedAt: string | null;
  /** Provider note for pause ownership checks. Keep it out of logs and public status. */
  pausedNote: string | null;
  pausedTimeoutInMinutes: number | null;
}

interface BuildkiteReadOptions {
  organization: string;
  token: string;
  fetch?: ProviderFetch;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProviderError("invalid-response");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ProviderError("invalid-response");
  }
  return value;
}

function uuid(value: unknown): string {
  const id = text(value);
  if (!uuidPattern.test(id)) {
    throw new ProviderError("invalid-response");
  }
  return id;
}

function timestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const result = text(value);
  if (!Number.isFinite(Date.parse(result))) throw new ProviderError("invalid-response");
  return result;
}

function connectionState(value: unknown): ConnectionState {
  switch (value) {
    case "never_connected":
    case "connected":
    case "disconnected":
    case "stopping":
    case "stopped":
    case "lost":
      return value;
    default:
      return "unknown";
  }
}

function runnerTag(tags: string[], key: string): string | null {
  const prefix = `${key}=`;
  const matches = tags.filter((tag) => tag.startsWith(prefix));
  if (matches.length !== 1) return null;
  return matches[0]?.slice(prefix.length) || null;
}

function parseRegistration(value: unknown): BuildkiteRegistration {
  const entry = object(value);
  const tags = entry.meta_data;
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    throw new ProviderError("invalid-response");
  }
  return {
    id: uuid(entry.id),
    graphqlId: text(entry.graphql_id),
    name: text(entry.name),
    queue: entry.queue == null ? null : text(entry.queue),
    connectionState: connectionState(entry.connection_state),
    bunnyAppId: runnerTag(tags, "bunny-app-id"),
    bunnyPodId: runnerTag(tags, "bunny-pod-id"),
    bunnyRegion: runnerTag(tags, "bunny-region"),
    runnerRelease: runnerTag(tags, "runner-release"),
    jobId: entry.job == null ? null : uuid(object(entry.job).id),
    lastJobFinishedAt: timestamp(entry.last_job_finished_at),
  };
}

function nextPage(link: string | null, request: URL, currentPage: number): number | null {
  if (!link) return null;
  let nextHref: string | undefined;
  // Commas in URI targets or quoted parameters are part of the same link.
  const links = link.matchAll(/(?:^|,)\s*<([^>]*)>((?:[^",]|"(?:[^"\\]|\\.)*")*)/g);
  for (const [, href, parameters] of links) {
    const attributes = parameters.matchAll(/;\s*([^\s=;]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]+)))?/g);
    const rel = [...attributes].find(([, name]) => name.toLowerCase() === "rel");
    const relations = rel?.[2]?.replace(/\\(.)/g, "$1") ?? rel?.[3];
    if (!relations?.toLowerCase().split(/\s+/).includes("next")) continue;
    if (nextHref !== undefined) throw new ProviderError("invalid-response");
    nextHref = href;
  }
  if (nextHref === undefined) return null;

  let target: URL;
  try {
    target = new URL(nextHref, request);
  } catch {
    throw new ProviderError("invalid-response");
  }
  const queueIds = target.searchParams.getAll("cluster_queue_id");
  const pages = target.searchParams.getAll("page");
  const page = Number(pages[0]);
  if (
    target.origin !== request.origin ||
    target.pathname !== request.pathname ||
    target.username || target.password || target.hash ||
    queueIds.length > 1 ||
    (queueIds.length === 1 && queueIds[0] !== request.searchParams.get("cluster_queue_id")) ||
    pages.length !== 1 ||
    page !== currentPage + 1 ||
    page > maxListPages
  ) {
    throw new ProviderError("invalid-response");
  }
  return page;
}

function buildkiteRateLimitDelayMs(headers: Headers): number | undefined {
  let delayMs: number | undefined;
  for (const quota of ["RateLimit", "RateLimit-User"]) {
    if (headers.get(quota + "-Remaining") !== "0" && !headers.has(quota + "-Warning")) continue;
    const reset = headers.get(quota + "-Reset");
    if (reset === null || !/^\d+$/.test(reset)) continue;
    const resetMs = Number(reset) * 1_000;
    if (Number.isSafeInteger(resetMs)) delayMs = Math.max(delayMs ?? 0, resetMs);
  }
  return delayMs;
}

function parseActivity(agent: Record<string, unknown>, state: ConnectionState): BuildkiteActivity {
  if (typeof agent.isRunningJob !== "boolean") throw new ProviderError("invalid-response");
  if (agent.isRunningJob) {
    const job = agent.job == null ? null : object(agent.job);
    return { kind: "busy", jobId: job?.uuid == null ? null : uuid(job.uuid) };
  }
  if (agent.job !== null) return { kind: "unknown" };
  switch (state) {
    case "connected":
      return { kind: "idle" };
    case "never_connected":
    case "disconnected":
    case "stopped":
    case "lost":
      return { kind: "offline" };
    default:
      return { kind: "unknown" };
  }
}

export interface BuildkiteClusterChoice {
  id: string;
  name: string;
}

export interface BuildkiteQueueChoice {
  id: string;
  key: string;
}

export class BuildkiteReadClient {
  readonly #organization: string;
  readonly #agentsUrl: URL;
  readonly #fetch: ProviderFetch;
  readonly #headers: Headers;
  #analyticsBlockedUntil = 0;

  constructor({ organization, token, fetch = globalThis.fetch }: BuildkiteReadOptions) {
    if (
      typeof organization !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(organization) ||
      typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#organization = organization;
    this.#agentsUrl = new URL(`/v2/organizations/${organization}/agents`, restOrigin);
    this.#fetch = fetch;
    this.#headers = new Headers({ Accept: "application/json", Authorization: `Bearer ${token}` });
  }

  async #getQueue(clusterId: string, queueId: string, signal?: AbortSignal) {
    if (!uuidPattern.test(clusterId) || !uuidPattern.test(queueId)) throw new ProviderError("invalid-request");
    const url = new URL(`/v2/organizations/${this.#organization}/clusters/${clusterId}/queues/${queueId}`, restOrigin);
    const queue = object(await readProviderJson({
      url, headers: this.#headers, fetch: this.#fetch, getRateLimitDelayMs: buildkiteRateLimitDelayMs, signal,
    }));
    if (text(queue.id).toLowerCase() !== queueId.toLowerCase()) throw new ProviderError("invalid-response");
    return queue;
  }

  async getQueueKey(clusterId: string, queueId: string, signal?: AbortSignal): Promise<string> {
    const queue = await this.#getQueue(clusterId, queueId, signal);
    return text(queue.key);
  }

  async getQueueSetup(clusterId: string, queueId: string, signal?: AbortSignal) {
    const queue = await this.#getQueue(clusterId, queueId, signal);
    const id = text(queue.graphql_id);
    const envelope = object(await readProviderJson({
      url: new URL(graphQLEndpoint), headers: this.#headers, fetch: this.#fetch, signal,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      body: {
        query: `query QueueSetup($id: ID!) {
          node(id: $id) { ... on ClusterQueue { id uuid key hosted dispatchPaused useGithubAppToken } }
        }`,
        variables: { id },
      },
    }));
    if (envelope.errors !== undefined) throw new ProviderError("invalid-response");
    const node = object(object(envelope.data).node);
    if (node.id !== id || uuid(node.uuid).toLowerCase() !== queueId.toLowerCase() || node.key !== queue.key ||
        typeof node.hosted !== "boolean" || typeof node.dispatchPaused !== "boolean" || typeof node.useGithubAppToken !== "boolean") {
      throw new ProviderError("invalid-response");
    }
    return { key: text(node.key), hosted: node.hosted, dispatchPaused: node.dispatchPaused, useGithubAppToken: node.useGithubAppToken };
  }

  async getAccessTokenScopes(signal?: AbortSignal): Promise<string[]> {
    const token = object(await readProviderJson({
      url: new URL("/v2/access-token", restOrigin), headers: this.#headers, fetch: this.#fetch, signal,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (!Array.isArray(token.scopes)) throw new ProviderError("invalid-response");
    return token.scopes.map(text);
  }

  async checkGitHubCodeAccess(repository: string, signal?: AbortSignal):
    Promise<"available" | "missing-provider" | "missing-repository" | "unverified"> {
    if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository)) throw new ProviderError("invalid-request");
    const collection = `/v2/organizations/${this.#organization}/repository_connections`;
    const read = (url: URL) => readProviderJson({
      url, headers: this.#headers, fetch: this.#fetch, signal, getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    });
    const response = await read(new URL(collection, restOrigin));
    if (!Array.isArray(response)) throw new ProviderError("invalid-response");
    const connections = response.map((entry) => {
      const connection = object(entry);
      return { id: uuid(connection.id), type: text(connection.type) };
    });
    const eligible = connections.filter(({ type }) => type === "github_code_access_app");
    // The REST schema lists a legacy GitHub App type without a code-access guarantee.
    let unverified = connections.some(({ type }) => type === "github_app");
    for (const { id } of eligible) {
      const url = new URL(`${collection}/${id}/repositories`, restOrigin);
      url.searchParams.set("repository", repository);
      let repositories: unknown;
      try {
        repositories = await read(url);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.status !== 422) throw error;
        unverified = true;
        continue;
      }
      if (!Array.isArray(repositories)) throw new ProviderError("invalid-response");
      if (repositories.some((entry) => text(object(entry).full_name).toLowerCase() === repository.toLowerCase())) {
        return "available";
      }
    }
    if (unverified) return "unverified";
    return eligible.length ? "missing-repository" : "missing-provider";
  }

  async listClusters(signal?: AbortSignal): Promise<BuildkiteClusterChoice[]> {
    const url = new URL(`/v2/organizations/${this.#organization}/clusters`, restOrigin);
    return this.#list(url, (entry) => {
      const cluster = object(entry);
      const id = text(cluster.id);
      if (!uuidPattern.test(id)) throw new ProviderError("invalid-response");
      return { id, name: text(cluster.name) };
    }, signal);
  }

  async listQueues(clusterId: string, signal?: AbortSignal): Promise<BuildkiteQueueChoice[]> {
    if (!uuidPattern.test(clusterId)) throw new ProviderError("invalid-request");
    const url = new URL(`/v2/organizations/${this.#organization}/clusters/${clusterId}/queues`, restOrigin);
    const queues = await this.#list(url, (entry) => {
      const queue = object(entry);
      const id = text(queue.id);
      if (!uuidPattern.test(id)) throw new ProviderError("invalid-response");
      return { id, key: text(queue.key), hosted: queue.hosted === true };
    }, signal);
    return queues.filter(({ key, hosted }) => !hosted && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(key))
      .map(({ id, key }) => ({ id, key }));
  }

  /** A paged observation of the queue. Use reconcileAgents to check missing known IDs. */
  async listAgents(queueId: string): Promise<BuildkiteRegistration[]> {
    if (!uuidPattern.test(queueId)) throw new ProviderError("invalid-request");
    const url = new URL(this.#agentsUrl);
    url.searchParams.set("cluster_queue_id", queueId);
    return this.#list(url, parseRegistration);
  }

  async #list<T extends { id: string }>(url: URL, parse: (entry: unknown) => T, signal?: AbortSignal): Promise<T[]> {
    url.searchParams.set("per_page", String(pageSize));
    const entries = new Map<string, T>();
    let page: number | null = 1;
    while (page !== null) {
      url.searchParams.set("page", String(page));
      const { data, headers } = await readProviderResponse({
        url, headers: this.#headers, fetch: this.#fetch, signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      });
      if (!Array.isArray(data)) throw new ProviderError("invalid-response");
      for (const entry of data) {
        const parsed = parse(entry);
        if (entries.has(parsed.id)) throw new ProviderError("invalid-response");
        entries.set(parsed.id, parsed);
      }
      // Follow the documented page number but never replay URLs or credentials from the header.
      page = nextPage(headers.get("Link"), url, page);
    }
    return [...entries.values()];
  }

  async getAgent(agentId: string): Promise<BuildkiteRegistration> {
    if (!uuidPattern.test(agentId)) throw new ProviderError("invalid-request");
    const url = new URL(`${this.#agentsUrl.href}/${agentId}`);
    const agent = parseRegistration(await readProviderJson({
      url, headers: this.#headers, fetch: this.#fetch,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (agent.id !== agentId) throw new ProviderError("invalid-response");
    return agent;
  }

  /**
   * Read missing known IDs directly. Direct reads establish registration state.
   * The lookup can return agents outside the queue, and null means HTTP 404.
   */
  async reconcileAgents(queueId: string, knownAgentIds: readonly string[]): Promise<{
    listed: BuildkiteRegistration[];
    directlyChecked: ReadonlyMap<string, BuildkiteRegistration | null>;
  }> {
    const listed = await this.listAgents(queueId);
    const listedIds = new Set(listed.map(({ id }) => id));
    const directlyChecked = new Map<string, BuildkiteRegistration | null>();
    for (const id of new Set(knownAgentIds)) {
      if (listedIds.has(id)) continue;
      try {
        directlyChecked.set(id, await this.getAgent(id));
      } catch (error) {
        if (!(error instanceof ProviderError) || error.kind !== "not-found") throw error;
        directlyChecked.set(id, null);
      }
    }
    return { listed, directlyChecked };
  }

  // Only optional analytics waits when GraphQL reports that either quota reserve is low.
  #fetchGraphQL: ProviderFetch = async (url, init) => {
    const response = await this.#fetch(url, init);
    let waitMs = response.status === 429 ? (buildkiteRateLimitDelayMs(response.headers) ?? 300_000) : 0;
    for (const [scope, reserve] of [["RateLimit-User", 1_000], ["RateLimit", 4_000]] as const) {
      const remaining = response.headers.get(`${scope}-Remaining`);
      const reset = response.headers.get(`${scope}-Reset`);
      if (remaining === null || !/^\d+$/.test(remaining) || Number(remaining) > reserve + 55) continue;
      const reportedDelay = reset !== null && /^\d+$/.test(reset) ? Number(reset) * 1_000 : NaN;
      waitMs = Math.max(waitMs, Number.isSafeInteger(reportedDelay) ? Math.max(1_000, reportedDelay) : 300_000);
    }
    if (waitMs > 0) this.#analyticsBlockedUntil = Math.max(this.#analyticsBlockedUntil, Date.now() + waitMs);
    return response;
  };

  /** Read a bounded page of command jobs assigned to this verified Buildkite registration. */
  async getAgentJobs(registration: Pick<BuildkiteRegistration, "id" | "graphqlId">, signal?: AbortSignal): Promise<BuildkiteAgentJobs> {
    if (!uuidPattern.test(registration.id) || !registration.graphqlId) throw new ProviderError("invalid-request");
    if (Date.now() < this.#analyticsBlockedUntil) throw new ProviderError("rate-limited");
    const envelope = object(await readProviderJson({
      url: new URL(graphQLEndpoint), headers: this.#headers, fetch: this.#fetchGraphQL, signal, retry: false,
      body: { query: agentJobsQuery, variables: { slug: `${this.#organization}/${registration.id}` } },
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (envelope.errors !== undefined) throw new ProviderError("invalid-response");
    const agent = object(object(envelope.data).agent);
    if (agent.id !== registration.graphqlId || agent.uuid !== registration.id) throw new ProviderError("invalid-response");
    const connection = object(agent.jobs);
    const { edges } = connection;
    const { hasNextPage } = object(connection.pageInfo);
    if (!Array.isArray(edges) || edges.length > 25 || typeof hasNextPage !== "boolean") throw new ProviderError("invalid-response");
    const ms = (value: unknown) => {
      const date = timestamp(value);
      return date === null ? null : Date.parse(date);
    };
    const jobs: BuildkiteJobFact[] = [];
    let complete = !hasNextPage;
    for (const edge of edges) {
      const node = object(object(edge).node);
      if (node.state !== "FINISHED" && node.state !== "TIMED_OUT" && node.state !== "CANCELED") continue;
      if (node.agent == null || object(node.agent).uuid !== registration.id) {
        complete = false;
        continue;
      }
      const startedAt = ms(node.startedAt);
      const finishedAt = ms(node.finishedAt) ?? (node.state === "CANCELED" ? ms(node.canceledAt) : null);
      if (startedAt === null || finishedAt === null || finishedAt < startedAt) {
        complete = false;
        continue;
      }
      const runnableAt = ms(node.runnableAt);
      if (node.state === "FINISHED" && (typeof node.passed !== "boolean" || typeof node.softFailed !== "boolean")) {
        throw new ProviderError("invalid-response");
      }
      jobs.push({
        id: uuid(node.uuid), startedAt, finishedAt, runnableAt: runnableAt !== null && runnableAt <= startedAt ? runnableAt : null,
        outcome: node.state === "TIMED_OUT" ? "timed-out" : node.state === "CANCELED" ? "canceled"
          : node.softFailed ? "soft-failed" : node.passed ? "passed" : "failed",
      });
    }
    return { connectedAt: ms(agent.connectedAt), jobs, complete };
  }

  async getAgentStatus(registration: BuildkiteRegistration): Promise<BuildkiteAgentStatus> {
    if (!uuidPattern.test(registration.id) || !registration.graphqlId) {
      throw new ProviderError("invalid-request");
    }
    const body = {
      query: agentStatusQuery,
      variables: { slug: `${this.#organization}/${registration.id}` },
    };
    const envelope = object(await readProviderJson({
      url: new URL(graphQLEndpoint), headers: this.#headers, fetch: this.#fetchGraphQL, body,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (envelope.errors !== undefined) {
      // Partial data with errors can't establish an idle or paused registration.
      throw new ProviderError("invalid-response");
    }
    const agent = object(object(envelope.data).agent);
    if (agent.id !== registration.graphqlId || agent.uuid !== registration.id) {
      throw new ProviderError("invalid-response");
    }
    const { paused, pausedNote, pausedTimeoutInMinutes, connectionState: rawState } = agent;
    const state = connectionState(typeof rawState === "string" ? rawState.toLowerCase() : rawState);
    if (
      typeof paused !== "boolean" ||
      (pausedNote !== null && typeof pausedNote !== "string")
    ) {
      throw new ProviderError("invalid-response");
    }
    if (pausedTimeoutInMinutes === null) {
      if (paused) throw new ProviderError("invalid-response");
    } else if (
      typeof pausedTimeoutInMinutes !== "number" ||
      !Number.isSafeInteger(pausedTimeoutInMinutes) ||
      pausedTimeoutInMinutes < 0
    ) {
      throw new ProviderError("invalid-response");
    }
    return {
      connectionState: state,
      activity: parseActivity(agent, state),
      paused,
      pausedAt: timestamp(agent.pausedAt),
      pausedNote,
      pausedTimeoutInMinutes,
    };
  }
}

export interface PauseRequest {
  /** Identifies the owning operation so a later read can attribute the pause. */
  note: string;
  /** Buildkite accepts 1 to 10,080 minutes and defaults to 5. Always send one. */
  timeoutInMinutes: number;
}

/**
 * Per-registration pause and resume. Each call sends one request and returns
 * on 204. A `conflict` (HTTP 422) means the agent was already paused or not
 * connected on pause, or not paused on resume: read the agent's status and
 * classify it before acting again. Never pause a whole queue.
 */
export class BuildkiteWriteClient {
  readonly #organization: string;
  readonly #agentsUrl: URL;
  readonly #fetch: ProviderFetch;
  readonly #headers: Headers;

  constructor({ organization, token, fetch = globalThis.fetch }: BuildkiteReadOptions) {
    if (
      typeof organization !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(organization) ||
      typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#organization = organization;
    this.#agentsUrl = new URL(`/v2/organizations/${organization}/agents`, restOrigin);
    this.#fetch = fetch;
    this.#headers = new Headers({ Authorization: `Bearer ${token}` });
  }

  /** Create a token for exactly one queue. Its value is only returned by this request. */
  async createQueueAgentToken(clusterId: string, queueId: string, description: string, signal: AbortSignal): Promise<string> {
    if (!uuidPattern.test(clusterId) || !uuidPattern.test(queueId) || !/^[ -~]{1,100}$/.test(description)) throw invalidWrite();
    const { status, data } = await sendProviderWrite({
      url: new URL(`/v2/organizations/${this.#organization}/clusters/${clusterId}/tokens`, restOrigin),
      method: "POST",
      fetch: this.#fetch,
      headers: this.#headers,
      signal,
      body: { description, allow_all_queues: false, allowed_queue_ids: [queueId] },
    });
    const result = data && typeof data === "object" ? data as Record<string, unknown> : {};
    const ids = result.allowed_queue_ids;
    if (status !== 201 || result.allow_all_queues !== false || !Array.isArray(ids) || ids.length !== 1 ||
        typeof ids[0] !== "string" || ids[0].toLowerCase() !== queueId.toLowerCase() ||
        typeof result.token !== "string" || !/^[\x21-\x7e]{1,512}$/.test(result.token)) {
      throw new ProviderWriteError("invalid-response", status, { uncertain: true });
    }
    return result.token;
  }

  async #send(agentId: string, action: "pause" | "resume", body?: unknown): Promise<void> {
    if (typeof agentId !== "string" || !uuidPattern.test(agentId)) throw invalidWrite();
    await sendProviderWrite({
      url: new URL(`${this.#agentsUrl.href}/${agentId}/${action}`),
      method: "PUT",
      fetch: this.#fetch,
      headers: this.#headers,
      body,
      classify: (status) => status === 422 ? "conflict" : undefined,
    });
  }

  async pauseAgent(agentId: string, { note, timeoutInMinutes }: PauseRequest): Promise<void> {
    if (
      typeof note !== "string" || !note.trim() || note.length > 255 || /[\x00-\x1f\x7f]/.test(note) ||
      !Number.isSafeInteger(timeoutInMinutes) || timeoutInMinutes < 1 || timeoutInMinutes > 10_080
    ) {
      throw invalidWrite();
    }
    await this.#send(agentId, "pause", { note, timeout_in_minutes: timeoutInMinutes });
  }

  async resumeAgent(agentId: string): Promise<void> {
    await this.#send(agentId, "resume");
  }
}

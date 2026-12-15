import { invalidWrite, ProviderError, ProviderWriteError, readProviderJson, readProviderResponse, sendProviderWrite, type ProviderFetch } from "./http.ts";

const restOrigin = "https://api.buildkite.com";
const agentOrigin = restOrigin.replace("https://api.", "https://agent.");
const graphQLUrl = new URL("https://graphql.buildkite.com/v1");
const accessTokenUrl = new URL("/v2/access-token", restOrigin);
const agentTokenUrl = new URL("/v3/token", agentOrigin);
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxListPages = 100;
const pageSize = 100;
const tokenReadTimeoutMs = 2_000;
export const queueKeyPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const organizationPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const asciiTokenPattern = /^[\x21-\x7e]+$/;
const digitsPattern = /^\d+$/;
const repositoryPattern = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const ipAllowListSplitPattern = /[\s,]+/;
const descriptionPattern = /^[ -~]{1,100}$/;
const agentTokenResponsePattern = /^[\x21-\x7e]{1,512}$/;
const controlCharPattern = /[\x00-\x1f\x7f]/;
const linkHeaderPattern = /(?:^|,)\s*<([^>]*)>((?:[^",]|"(?:[^"\\]|\\.)*")*)/g;
const linkParamPattern = /;\s*([^\s=;]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]+)))?/g;
const quotedEscapePattern = /\\(.)/g;
const whitespacePattern = /\s+/;
const rateLimitQuotaHeaders = [
  ["RateLimit-Remaining", "RateLimit-Warning", "RateLimit-Reset"],
  ["RateLimit-User-Remaining", "RateLimit-User-Warning", "RateLimit-User-Reset"],
] as const;
const graphQLQuotaReserves = [
  ["RateLimit-User-Remaining", "RateLimit-User-Reset", 1_000 + 55],
  ["RateLimit-Remaining", "RateLimit-Reset", 4_000 + 55],
] as const;
const bunnyAppIdPrefix = "bunny-app-id=";
const bunnyPodIdPrefix = "bunny-pod-id=";
const bunnyRegionPrefix = "bunny-region=";
const runnerReleasePrefix = "runner-release=";
const ambiguousTag = Symbol("ambiguous");

// A slug scopes the lookup to the configured organization. The returned IDs
// must also agree with the registration observed through the REST API.
const statusFields = `{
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
  }`;
const agentStatusQuery = `query AgentStatus($slug: ID!) { agent(slug: $slug) ${statusFields} }`;
const agentStatusesQueries = Array.from({ length: 9 }, (_, count) => {
  if (count === 0) return "";
  let args = "$s0: ID!";
  let selections = `a0: agent(slug: $s0) ${statusFields}`;
  for (let i = 1; i < count; i++) {
    args += `, $s${i}: ID!`;
    selections += `\na${i}: agent(slug: $s${i}) ${statusFields}`;
  }
  return `query AgentStatuses(${args}) { ${selections} }`;
});
const queueDemandQuery = `query QueueDemand($id: ID!) {
          node(id: $id) { ... on ClusterQueue {
            id uuid key hosted dispatchPaused metrics { timestamp waitingJobsCount runningJobsCount }
          } }
        }`;
const queueSetupQuery = `query QueueSetup($id: ID!) {
          node(id: $id) { ... on ClusterQueue { id uuid key hosted dispatchPaused useGithubAppToken } }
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
  tokenReadTimeoutMs?: number;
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

function timestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(text(value));
  if (!Number.isFinite(parsed)) throw new ProviderError("invalid-response");
  return parsed;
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

type TagSlot = string | null | undefined | typeof ambiguousTag;

function recordTag(current: TagSlot, value: string): TagSlot {
  return current === undefined ? (value || null) : ambiguousTag;
}

function finalizeTag(slot: TagSlot): string | null {
  return typeof slot === "string" ? slot : null;
}

function parseRegistration(value: unknown): BuildkiteRegistration {
  const entry = object(value);
  const tags = entry.meta_data;
  if (!Array.isArray(tags)) {
    throw new ProviderError("invalid-response");
  }
  let bunnyAppId: TagSlot;
  let bunnyPodId: TagSlot;
  let bunnyRegion: TagSlot;
  let runnerRelease: TagSlot;
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i];
    if (typeof tag !== "string") throw new ProviderError("invalid-response");
    if (tag.startsWith(bunnyAppIdPrefix)) bunnyAppId = recordTag(bunnyAppId, tag.slice(bunnyAppIdPrefix.length));
    else if (tag.startsWith(bunnyPodIdPrefix)) bunnyPodId = recordTag(bunnyPodId, tag.slice(bunnyPodIdPrefix.length));
    else if (tag.startsWith(bunnyRegionPrefix)) bunnyRegion = recordTag(bunnyRegion, tag.slice(bunnyRegionPrefix.length));
    else if (tag.startsWith(runnerReleasePrefix)) runnerRelease = recordTag(runnerRelease, tag.slice(runnerReleasePrefix.length));
  }
  return {
    id: uuid(entry.id),
    graphqlId: text(entry.graphql_id),
    name: text(entry.name),
    queue: entry.queue == null ? null : text(entry.queue),
    connectionState: connectionState(entry.connection_state),
    bunnyAppId: finalizeTag(bunnyAppId),
    bunnyPodId: finalizeTag(bunnyPodId),
    bunnyRegion: finalizeTag(bunnyRegion),
    runnerRelease: finalizeTag(runnerRelease),
    jobId: entry.job == null ? null : uuid(object(entry.job).id),
    lastJobFinishedAt: timestamp(entry.last_job_finished_at),
  };
}

function nextPage(link: string | null, request: URL, currentPage: number): number | null {
  if (!link) return null;
  let nextHref: string | undefined;
  // Commas in URI targets or quoted parameters are part of the same link.
  for (const [, href, parameters] of link.matchAll(linkHeaderPattern)) {
    let rel: RegExpExecArray | undefined;
    for (const attribute of parameters!.matchAll(linkParamPattern)) {
      if (attribute[1]!.toLowerCase() === "rel") {
        rel = attribute;
        break;
      }
    }
    const relations = rel?.[2]?.replace(quotedEscapePattern, "$1") ?? rel?.[3];
    if (!relations?.toLowerCase().split(whitespacePattern).includes("next")) continue;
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
  for (let i = 0; i < rateLimitQuotaHeaders.length; i++) {
    const [remainingHeader, warningHeader, resetHeader] = rateLimitQuotaHeaders[i]!;
    if (headers.get(remainingHeader) !== "0" && !headers.has(warningHeader)) continue;
    const reset = headers.get(resetHeader);
    if (reset === null || !digitsPattern.test(reset)) continue;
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

export interface BuildkitePoolQueue {
  clusterId: string;
  queueId: string;
  queueKey: string;
}

export interface AgentTokenPreflight {
  status: "verified" | "unverified";
  warnings: string[];
}

type AgentTokenRejection = {
  status: "rejected";
  code: string;
  field: "agentToken" | "queueId" | "queueKey";
  message: string;
};

function tokenRejection(code: string, message: string, field: AgentTokenRejection["field"] = "agentToken"): AgentTokenRejection {
  return { status: "rejected", code, field, message };
}

const registrationWarning = "Agent token is unverified. The first runner registration is the real check. Wait for one runner to register before scaling out. A 401 can mean the queue denied access or the token is bad. A “failed to connect” error can mean the queue is missing. For IP restriction errors, check the runner container’s egress against the token’s allow list.";

function identityField(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function tokenTimestamp(value: unknown): number | null | undefined {
  if (value == null) return null;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

const unclusteredTokenTypes = /^(?:unclustered|legacy|organization)(?:_agent)?(?:_token)?$/;
const clusterTokenTypes = /^(?:(?:scoped_)?cluster(?:ed)?|scoped|(?:organization_)?queue)(?:_agent)?(?:_token)?$/;

export class BuildkiteReadClient {
  readonly #organization: string;
  readonly #agentsUrl: URL;
  readonly #fetch: ProviderFetch;
  readonly #headers: Headers;
  readonly #tokenReadTimeoutMs: number;
  #analyticsBlockedUntil = 0;
  readonly #queueIds = new Map<string, { id: string; key: string; expires: number }>();

  constructor({ organization, token, fetch = globalThis.fetch, tokenReadTimeoutMs: timeout = tokenReadTimeoutMs }: BuildkiteReadOptions) {
    if (
      typeof organization !== "string" || !organizationPattern.test(organization) ||
      typeof token !== "string" || !asciiTokenPattern.test(token)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#organization = organization;
    this.#agentsUrl = new URL(`/v2/organizations/${organization}/agents`, restOrigin);
    this.#fetch = fetch;
    this.#headers = new Headers({ Accept: "application/json", Authorization: `Bearer ${token}` });
    this.#tokenReadTimeoutMs = timeout;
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

  async #queueNode(clusterId: string, queueId: string, demand: boolean, signal?: AbortSignal) {
    const cacheKey = clusterId + "/" + queueId;
    let identity = demand ? this.#queueIds.get(cacheKey) : undefined;
    if (!identity || identity.expires <= Date.now()) {
      const queue = await this.#getQueue(clusterId, queueId, signal);
      identity = { id: text(queue.graphql_id), key: text(queue.key), expires: Date.now() + 300_000 };
    }
    const { id, key } = identity;
    const envelope = object(await readProviderJson({
      url: graphQLUrl, headers: this.#headers, fetch: this.#fetchGraphQL, signal,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      body: {
        query: demand ? queueDemandQuery : queueSetupQuery,
        variables: { id },
      },
    }));
    if (envelope.errors !== undefined) throw new ProviderError("invalid-response");
    const node = object(object(envelope.data).node);
    if (node.id !== id || uuid(node.uuid).toLowerCase() !== queueId.toLowerCase() || node.key !== key ||
        typeof node.hosted !== "boolean" || typeof node.dispatchPaused !== "boolean") {
      this.#queueIds.delete(cacheKey);
      throw new ProviderError("invalid-response");
    }
    if (demand) {
      if (this.#queueIds.size >= 256) this.#queueIds.delete(this.#queueIds.keys().next().value!);
      this.#queueIds.set(cacheKey, identity);
    }
    return { metrics: node.metrics, useGithubAppToken: node.useGithubAppToken, key: text(node.key), hosted: node.hosted, dispatchPaused: node.dispatchPaused };
  }

  async getQueueSetup(clusterId: string, queueId: string, signal?: AbortSignal) {
    const { key, hosted, dispatchPaused, useGithubAppToken } = await this.#queueNode(clusterId, queueId, false, signal);
    if (typeof useGithubAppToken !== "boolean") throw new ProviderError("invalid-response");
    return { key, hosted, dispatchPaused, useGithubAppToken };
  }

  async getQueueDemand({ clusterId, queueId, queueKey }: BuildkitePoolQueue, signal?: AbortSignal) {
    const node = await this.#queueNode(clusterId, queueId, true, signal);
    if (node.key !== queueKey || node.hosted || node.dispatchPaused) throw new ProviderError("invalid-response");
    const { timestamp, waitingJobsCount: waiting, runningJobsCount: running } = object(node.metrics);
    const at = tokenTimestamp(timestamp);
    if (at == null || typeof waiting !== "number" || typeof running !== "number" ||
        !Number.isSafeInteger(waiting) || !Number.isSafeInteger(running) || waiting < 0 || running < 0 ||
        !Number.isSafeInteger(waiting + running)) throw new ProviderError("invalid-response");
    return { at, jobs: waiting + running };
  }

  async getAccessTokenScopes(signal?: AbortSignal): Promise<string[]> {
    const token = object(await readProviderJson({
      url: accessTokenUrl, headers: this.#headers, fetch: this.#fetch, signal,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (!Array.isArray(token.scopes)) throw new ProviderError("invalid-response");
    return token.scopes.map(text);
  }

  async checkGitHubCodeAccess(repository: string, signal?: AbortSignal):
    Promise<"available" | "missing-provider" | "missing-repository" | "unverified"> {
    if (!repositoryPattern.test(repository)) throw new ProviderError("invalid-request");
    const collection = `/v2/organizations/${this.#organization}/repository_connections`;
    const read = (url: URL) => readProviderJson({
      url, headers: this.#headers, fetch: this.#fetch, signal, getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    });
    const response = await read(new URL(collection, restOrigin));
    if (!Array.isArray(response)) throw new ProviderError("invalid-response");
    const eligibleIds: string[] = [];
    // The REST schema lists a legacy GitHub App type without a code-access guarantee.
    let unverified = false;
    for (const entry of response) {
      const connection = object(entry);
      const id = uuid(connection.id);
      const type = text(connection.type);
      if (type === "github_code_access_app") eligibleIds.push(id);
      else if (type === "github_app") unverified = true;
    }
    const targetRepo = repository.toLowerCase();
    for (const id of eligibleIds) {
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
      if (repositories.some((entry) => text(object(entry).full_name).toLowerCase() === targetRepo)) {
        return "available";
      }
    }
    if (unverified) return "unverified";
    return eligibleIds.length ? "missing-repository" : "missing-provider";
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
      return { id: uuid(queue.id), key: text(queue.key), hosted: queue.hosted === true };
    }, signal);
    const result: BuildkiteQueueChoice[] = [];
    for (const { id, key, hosted } of queues) {
      if (!hosted && queueKeyPattern.test(key)) result.push({ id, key });
    }
    return result;
  }

  /** Check a pasted agent token without registering an agent or using the manager's credentials on the Agent API. */
  async preflightAgentToken(
    agentToken: string, { clusterId, queueId, queueKey }: BuildkitePoolQueue, signal: AbortSignal, now = Date.now,
  ): Promise<AgentTokenPreflight | AgentTokenRejection> {
    const identityRead = readProviderJson({
      url: agentTokenUrl,
      headers: { Authorization: `Token ${agentToken}` },
      fetch: this.#fetch,
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.#tokenReadTimeoutMs)]),
      retry: false,
      successStatus: 200,
    }).then(object).catch((error: unknown) => error instanceof ProviderError ? error : null);
    const queueRead = this.#getQueue(clusterId, queueId, signal)
      .then((queue) => ({
        key: text(queue.key), hosted: queue.hosted, hostedAgents: queue.hosted_agents, dispatchPaused: queue.dispatch_paused,
      }))
      .catch((error: unknown) => error instanceof ProviderError ? error : null);
    const [identityResult, queue] = await Promise.all([identityRead, queueRead]);

    if (identityResult instanceof ProviderError && (identityResult.status === 401 || identityResult.status === 403)) {
      return tokenRejection(`agent-token-auth-${identityResult.status}`,
        `Buildkite rejected the agent token (HTTP ${identityResult.status}). Check the token value and its IP allow list.`);
    }
    const identity = identityResult instanceof ProviderError ? null : identityResult;
    const tokenType = typeof identity?.token_type === "string" ? identity.token_type.toLowerCase() : "";
    if (unclusteredTokenTypes.test(tokenType)) {
      return tokenRejection("agent-token-unclustered", "Buildkite identified a legacy or unclustered agent token. Use a token for the selected cluster.");
    }
    const organization = identityField(identity?.organization_slug, organizationPattern);
    const cluster = identityField(identity?.cluster_uuid, uuidPattern);
    const identityQueueId = identity?.organization_queue_uuid;
    const identityQueueKey = identity?.organization_queue_key;
    const tokenQueueId = identityField(identityQueueId, uuidPattern);
    const tokenQueueKey = identityField(identityQueueKey, queueKeyPattern);
    if (organization && organization.toLowerCase() !== this.#organization.toLowerCase()) {
      return tokenRejection("agent-token-organization-mismatch", "The agent token belongs to a different Buildkite organization.");
    }
    if (cluster && cluster.toLowerCase() !== clusterId.toLowerCase()) {
      return tokenRejection("agent-token-cluster-mismatch", "The agent token belongs to a different Buildkite cluster.");
    }
    if ((tokenQueueId && tokenQueueId.toLowerCase() !== queueId.toLowerCase()) ||
        (tokenQueueKey && tokenQueueKey !== queueKey)) {
      return tokenRejection("agent-token-queue-mismatch", "The agent token belongs to a different Buildkite queue.");
    }
    if (!queue || queue instanceof ProviderError) {
      if (queue?.kind === "not-found") {
        return tokenRejection("agent-token-queue-missing", "The selected Buildkite queue was not found in the cluster.", "queueId");
      }
      return tokenRejection("agent-token-queue-unavailable", "The manager could not verify the Buildkite queue. Check the manager’s API access to the cluster and try again.", "queueId");
    }
    if (queue.key !== queueKey) {
      return tokenRejection("agent-token-queue-key-mismatch", "The selected Buildkite queue key does not match that queue.", "queueKey");
    }
    if (queue.hosted === true || queue.hostedAgents != null) {
      return tokenRejection("agent-token-queue-hosted", "The selected queue is Buildkite-hosted. Choose a self-hosted queue.", "queueId");
    }
    // The REST API can omit hosted for a self-hosted queue.
    if (queue.hosted !== false && queue.hosted !== undefined) {
      return tokenRejection("agent-token-queue-unavailable", "The manager could not verify that the selected Buildkite queue is self-hosted.", "queueId");
    }

    const warnings: string[] = [];
    if (queue.dispatchPaused === true) warnings.push("Job dispatch is paused for the selected Buildkite queue.");
    const id = identityField(identity?.uuid, uuidPattern);
    const identityVerified = !!(id && organization && cluster && clusterTokenTypes.test(tokenType) &&
      (identityQueueId == null || identityQueueId === "" || tokenQueueId) &&
      (identityQueueKey == null || identityQueueKey === "" || tokenQueueKey));
    if (!identityVerified) warnings.push("The manager could not verify the agent token’s identity with Buildkite.");

    let scopeVerified = false;
    if (id) {
      const url = new URL(`/v2/organizations/${this.#organization}/clusters/${clusterId}/tokens/${id}`, restOrigin);
      // Buildkite otherwise returns 404 for revoked tokens.
      url.searchParams.set("include_revoked", "true");
      // Buildkite can hide token details without the relevant cluster permissions.
      const scope = await readProviderJson({
        url, headers: this.#headers, fetch: this.#fetch,
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.#tokenReadTimeoutMs)]),
        retry: false, successStatus: 200,
      }).then(object).catch(() => null);
      if (scope && identityField(scope.id, uuidPattern)?.toLowerCase() === id.toLowerCase()) {
        const revokedAt = tokenTimestamp(scope.revoked_at);
        const accessRevokedAt = tokenTimestamp(scope.agent_access_revoked_at);
        if (typeof revokedAt === "number" || typeof accessRevokedAt === "number") {
          return tokenRejection("agent-token-revoked", "The Buildkite agent token has been revoked.");
        }
        const expiresAt = tokenTimestamp(scope.expires_at);
        if (typeof expiresAt === "number" && expiresAt <= now()) {
          return tokenRejection("agent-token-expired", "The Buildkite agent token has expired.");
        }
        const allowedQueues = scope.allow_all_queues === false && Array.isArray(scope.allowed_queue_ids) &&
          scope.allowed_queue_ids.every((id) => typeof id === "string" && uuidPattern.test(id))
          ? scope.allowed_queue_ids : null;
        if (allowedQueues && !allowedQueues.some((id) => id.toLowerCase() === queueId.toLowerCase())) {
          return tokenRejection("agent-token-queue-denied", "The Buildkite agent token does not allow the selected queue.");
        }
        const permissions = Array.isArray(scope.permissions) && scope.permissions.every((value) => typeof value === "string")
          ? scope.permissions : null;
        if (permissions && !permissions.includes("run_jobs")) {
          warnings.push("The Buildkite agent token lacks the run_jobs permission.");
        }
        const ipAllowList = typeof scope.allowed_ip_addresses === "string" ? scope.allowed_ip_addresses.trim() : "";
        if (ipAllowList && !ipAllowList.split(ipAllowListSplitPattern).includes("0.0.0.0/0")) {
          warnings.push("The runner container’s egress must be inside the Buildkite agent token’s IP allow list.");
        }
        scopeVerified = (scope.allow_all_queues === true || allowedQueues !== null) && permissions !== null &&
          revokedAt !== undefined && accessRevokedAt !== undefined && expiresAt !== undefined &&
          (scope.allowed_ip_addresses == null || typeof scope.allowed_ip_addresses === "string");
      }
    }
    if (!scopeVerified) warnings.push("The manager could not verify the agent token’s restrictions with Buildkite.");
    if (identityVerified && scopeVerified) return { status: "verified", warnings };
    return { status: "unverified", warnings: [registrationWarning, ...warnings] };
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
    const listedIds = new Set<string>();
    for (const agent of listed) listedIds.add(agent.id);
    const seenMissing = new Set<string>();
    const missing: string[] = [];
    for (const id of knownAgentIds) {
      if (!listedIds.has(id) && !seenMissing.has(id)) {
        seenMissing.add(id);
        missing.push(id);
      }
    }
    const directlyChecked = new Map<string, BuildkiteRegistration | null>();
    for (let offset = 0; offset < missing.length; offset += 6) {
      await Promise.all(missing.slice(offset, offset + 6).map(async (id) => {
        try {
          directlyChecked.set(id, await this.getAgent(id));
        } catch (error) {
          if (!(error instanceof ProviderError) || error.kind !== "not-found") throw error;
          directlyChecked.set(id, null);
        }
      }));
    }
    return { listed, directlyChecked };
  }

  // Only optional analytics waits when GraphQL reports that either quota reserve is low.
  #fetchGraphQL: ProviderFetch = async (url, init) => {
    const response = await this.#fetch(url, init);
    let waitMs = response.status === 429 ? (buildkiteRateLimitDelayMs(response.headers) ?? 300_000) : 0;
    for (let i = 0; i < graphQLQuotaReserves.length; i++) {
      const [remainingHeader, resetHeader, threshold] = graphQLQuotaReserves[i]!;
      const remaining = response.headers.get(remainingHeader);
      if (remaining === null || !digitsPattern.test(remaining) || Number(remaining) > threshold) continue;
      const reset = response.headers.get(resetHeader);
      const reportedDelay = reset !== null && digitsPattern.test(reset) ? Number(reset) * 1_000 : NaN;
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
      url: graphQLUrl, headers: this.#headers, fetch: this.#fetchGraphQL, signal, retry: false,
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
    const jobs: BuildkiteJobFact[] = [];
    let complete = !hasNextPage;
    for (const edge of edges) {
      const node = object(object(edge).node);
      if (node.state !== "FINISHED" && node.state !== "TIMED_OUT" && node.state !== "CANCELED") continue;
      if (node.agent == null || object(node.agent).uuid !== registration.id) {
        complete = false;
        continue;
      }
      const startedAt = timestampMs(node.startedAt);
      const finishedAt = timestampMs(node.finishedAt) ?? (node.state === "CANCELED" ? timestampMs(node.canceledAt) : null);
      if (startedAt === null || finishedAt === null || finishedAt < startedAt) {
        complete = false;
        continue;
      }
      const runnableAt = timestampMs(node.runnableAt);
      if (node.state === "FINISHED" && (typeof node.passed !== "boolean" || typeof node.softFailed !== "boolean")) {
        throw new ProviderError("invalid-response");
      }
      jobs.push({
        id: uuid(node.uuid), startedAt, finishedAt, runnableAt: runnableAt !== null && runnableAt <= startedAt ? runnableAt : null,
        outcome: node.state === "TIMED_OUT" ? "timed-out" : node.state === "CANCELED" ? "canceled"
          : node.softFailed ? "soft-failed" : node.passed ? "passed" : "failed",
      });
    }
    return { connectedAt: timestampMs(agent.connectedAt), jobs, complete };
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
      url: graphQLUrl, headers: this.#headers, fetch: this.#fetchGraphQL, body,
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (envelope.errors !== undefined) {
      // Partial data with errors can't establish an idle or paused registration.
      throw new ProviderError("invalid-response");
    }
    return this.#parseStatus(object(envelope.data).agent, registration);
  }

  /** One GraphQL request per control-loop batch. Keep critical drain reads independent. */
  async getAgentStatuses(registrations: BuildkiteRegistration[]): Promise<(BuildkiteAgentStatus | null)[]> {
    const count = registrations.length;
    if (!count || count > 8) throw new ProviderError("invalid-request");
    const variables: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      const registration = registrations[i]!;
      if (!uuidPattern.test(registration.id) || !registration.graphqlId) throw new ProviderError("invalid-request");
      variables["s" + i] = `${this.#organization}/${registration.id}`;
    }
    const envelope = object(await readProviderJson({
      url: graphQLUrl, headers: this.#headers, fetch: this.#fetchGraphQL,
      body: { query: agentStatusesQueries[count]!, variables },
      getRateLimitDelayMs: buildkiteRateLimitDelayMs,
    }));
    if (envelope.errors !== undefined) throw new ProviderError("invalid-response");
    const data = object(envelope.data);
    const results: (BuildkiteAgentStatus | null)[] = new Array(count);
    for (let i = 0; i < count; i++) {
      try { results[i] = this.#parseStatus(data["a" + i], registrations[i]!); }
      catch { results[i] = null; }
    }
    return results;
  }

  #parseStatus(value: unknown, registration: BuildkiteRegistration): BuildkiteAgentStatus {
    const agent = object(value);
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
      typeof organization !== "string" || !organizationPattern.test(organization) ||
      typeof token !== "string" || !asciiTokenPattern.test(token)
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
    if (!uuidPattern.test(clusterId) || !uuidPattern.test(queueId) || !descriptionPattern.test(description)) throw invalidWrite();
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
        typeof result.token !== "string" || !agentTokenResponsePattern.test(result.token)) {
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
      typeof note !== "string" || !note.trim() || note.length > 255 || controlCharPattern.test(note) ||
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

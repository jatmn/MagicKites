import { Buffer } from "node:buffer";
import {
  invalidWrite,
  ProviderError,
  ProviderWriteError,
  providerHttp,
  type ApiMeter,
  type ProviderFetch,
} from "./http.ts";

const restOrigin = "https://api.buildkite.com";
const agentOrigin = restOrigin.replace("https://api.", "https://agent.");
const graphQLEndpoint = "https://graphql.buildkite.com/v1";
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxListPages = 100;
const defaultInteractiveListPages = 5;
const defaultFirstPageTimeoutMs = 2_000;
const defaultListTotalBudgetMs = 4_000;
const backgroundListBudgetMs = 20_000;
const pageSize = 100;
/** Recent failures change slowly and cost GraphQL complexity on every read. */
const recentFailedTtlMs = 60_000;
const tokenReadTimeoutMs = 2_000;
export const queueKeyPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const organizationPattern = /^[a-z0-9][a-z0-9_-]*$/i;
const pipelineSlugPattern = /^[a-z0-9][a-z0-9_-]{0,100}$/i;
const minJobPriority = -10_000;
const maxJobPriority = 10_000;
const defaultHighPriority = 100;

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

// Five additional objects per command (build, the user who canceled it,
// pipeline, repository, step). Allow 200 points per page including connection
// overhead at default weights.
const analyticsPageReserve = 200;
const analyticsJobFields = `uuid runnableAt startedAt finishedAt canceledAt state passed softFailed
  label url exitStatus signal signalReason step { key }
  build { number uuid branch canceledBy { name } }
  pipeline { name slug repository { url } }`;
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
            agent { uuid }
            ${analyticsJobFields}
          }
        }
      }
    }
  }
}`;

export interface BuildkiteJobFact {
  source?: "buildkite" | "github";
  pipelineName?: string | null;
  pipelineSlug?: string | null;
  repository?: string | null;
  branch?: string | null;
  buildNumber?: number | null;
  buildId?: string | null;
  label?: string | null;
  webUrl?: string | null;
  exitStatus?: number | null;
  /** The signal that killed the command, and why the agent sent it. */
  signal?: string | null;
  signalReason?: string | null;
  /** The user who canceled the build, for a canceled job. */
  canceledBy?: string | null;
  id: string;
  runnableAt: number | null;
  startedAt: number;
  finishedAt: number;
  outcome: "passed" | "failed" | "soft-failed" | "timed-out" | "canceled";
}

export const sharedJobsPerRead = 8;
export interface BuildkiteSharedJob {
  jobId: string;
  organization: string;
  queueId: string;
  appId: string;
}

export interface BuildkiteAgentJobs {
  connectedAt: number | null;
  jobs: BuildkiteJobFact[];
  /** This page represents the whole connection, so absence is usable evidence. */
  complete: boolean;
}

export type BuildkiteLiveJobState =
  | "running"
  | "scheduled"
  | "assigned"
  | "accepted"
  | "waiting"
  | "failed"
  | "canceled"
  | "timed_out";

export interface BuildkiteLiveJob {
  id: string;
  graphqlId: string | null;
  buildId: string;
  buildNumber: number;
  pipelineSlug: string;
  pipelineName: string;
  repository: string | null;
  label: string;
  state: BuildkiteLiveJobState;
  webUrl: string | null;
  queue: string | null;
  queueId?: string;
  agentQueryRules: readonly string[];
  /** Direct acquisition ignores tag rules, so require a verified queue-only request. */
  acquisitionOrder?: number;
  priority: number;
  queuedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  agentId: string | null;
  agentName: string | null;
  exitStatus: number | null;
  failureReason: string | null;
  signal: string | null;
  signalReason: string | null;
  canceledBy: string | null;
  retriedInJobId: string | null;
  retriedInJobUrl: string | null;
  stepKey: string | null;
}

export interface BuildkiteLiveJobsSnapshot {
  running: BuildkiteLiveJob[];
  waiting: BuildkiteLiveJob[];
  recentFailed: BuildkiteLiveJob[];
}

export interface BuildkiteJobRef {
  pipelineSlug: string;
  buildNumber: number;
  jobId: string;
  graphqlId?: string | null;
}

export interface BuildkiteReprioritizeRequest extends BuildkiteJobRef {
  priority: number;
  allowFallback?: boolean;
}

export interface BuildkiteReprioritizeResult {
  status: "reprioritized" | "unsupported-in-place" | "requeue-failed";
  priority: number;
  fallbackUsed: boolean;
  canceled?: boolean;
  newJobId?: string;
  newJobUrl?: string | null;
  reason?: string;
}

export interface BuildkiteRetryRequest extends BuildkiteJobRef {
  priority?: number;
  highPriority?: boolean;
}

export interface BuildkiteRetryResult {
  jobId: string;
  originalJobId: string;
  buildNumber: number;
  pipelineSlug: string;
  webUrl: string | null;
  priority: number;
  highPriority: boolean;
}

export interface BuildkiteRetryBuildResult {
  pipelineSlug: string;
  buildNumber: number;
  highPriority: boolean;
  retried: BuildkiteRetryResult[];
  failed: Array<{ jobId: string; error: string }>;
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
  /** The current job with its pipeline and build, when the REST record names them, so it can be canceled. */
  job?: BuildkiteJobRef;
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
  meter?: ApiMeter;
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
  if (!Number.isFinite(Date.parse(result)))
    throw new ProviderError("invalid-response");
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

function deriveAgentGraphqlId(id: string): string {
  return Buffer.from(`Agent---${id}`, "utf8").toString("base64");
}

function safeBuildkiteUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.origin === "https://buildkite.com" &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function parseRepositoryLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Normalize git@host:owner/repo.git or https://host/owner/repo.git without exposing credentials.
  const ssh = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(trimmed);
  if (ssh) return ssh[1]!;
  try {
    const url = new URL(trimmed);
    const cleaned = url.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
    return cleaned || null;
  } catch {
    return /^[\w.-]+\/[\w.-]+$/.test(trimmed)
      ? trimmed.replace(/\.git$/i, "")
      : null;
  }
}

const timestampMs = (value: unknown) => {
  const date = timestamp(value);
  return date === null ? null : Date.parse(date);
};

function terminalCommand(node: Record<string, unknown>) {
  return (
    node.state === "FINISHED" ||
    node.state === "TIMED_OUT" ||
    node.state === "CANCELED"
  );
}

function commandFact(node: Record<string, unknown>): BuildkiteJobFact | null {
  const startedAt = timestampMs(node.startedAt);
  const finishedAt =
    timestampMs(node.finishedAt) ??
    (node.state === "CANCELED" ? timestampMs(node.canceledAt) : null);
  if (startedAt === null || finishedAt === null || finishedAt < startedAt) {
    return null;
  }
  const runnableAt = timestampMs(node.runnableAt);
  if (
    node.state === "FINISHED" &&
    (typeof node.passed !== "boolean" || typeof node.softFailed !== "boolean")
  ) {
    throw new ProviderError("invalid-response");
  }
  return {
    ...jobIdentity(node),
    ...jobEnding(node),
    id: uuid(node.uuid),
    startedAt,
    finishedAt,
    runnableAt:
      runnableAt !== null && runnableAt <= startedAt ? runnableAt : null,
    outcome:
      node.state === "TIMED_OUT"
        ? "timed-out"
        : node.state === "CANCELED"
          ? "canceled"
          : node.softFailed
            ? "soft-failed"
            : node.passed
              ? "passed"
              : "failed",
  };
}

function jobIdentity(node: Record<string, unknown>) {
  const build = node.build == null ? {} : object(node.build);
  const pipeline = node.pipeline == null ? {} : object(node.pipeline);
  const repository =
    pipeline.repository == null ? null : object(pipeline.repository).url;
  const key = node.step == null ? null : object(node.step).key;
  const optional = (value: unknown) =>
    typeof value === "string" && value.trim() ? value : null;
  const status =
    typeof node.exitStatus === "string" && /^-?\d+$/.test(node.exitStatus)
      ? Number(node.exitStatus)
      : null;
  return {
    source: "buildkite" as const,
    pipelineName: optional(pipeline.name),
    pipelineSlug: optional(pipeline.slug),
    repository: parseRepositoryLabel(repository),
    branch: optional(build.branch),
    buildNumber:
      typeof build.number === "number" && Number.isSafeInteger(build.number)
        ? build.number
        : null,
    buildId: optional(build.uuid),
    label: optional(node.label) ?? optional(key),
    webUrl: safeBuildkiteUrl(node.url),
    exitStatus: Number.isSafeInteger(status) ? status : null,
  };
}

const signalPattern = /^[A-Z][A-Z0-9]{0,15}$/;
const signalReasonPattern = /^[A-Z][A-Z_]{0,39}$/;

/**
 * What Buildkite reports about how a finished command ended: the signal that
 * killed it, why the agent sent that signal, and who canceled the build.
 */
function jobEnding(node: Record<string, unknown>) {
  const build = optionalObject(node.build);
  const name = optionalText(optionalObject(build?.canceledBy)?.name);
  return {
    signal:
      typeof node.signal === "string" && signalPattern.test(node.signal)
        ? node.signal
        : null,
    signalReason:
      typeof node.signalReason === "string" &&
      signalReasonPattern.test(node.signalReason)
        ? node.signalReason.toLowerCase()
        : null,
    canceledBy:
      node.state === "CANCELED" || node.state === "CANCELING"
        ? (name?.slice(0, 200) ?? null)
        : null,
  };
}

/**
 * Errors that only null the build's optional cancel actor, which a token may
 * not be allowed to read. GraphQL nulls just that field and keeps the rest of
 * the data, so the actor reads as not reported. Any other error fails the read.
 */
function onlyCancelActorErrors(errors: unknown): boolean {
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((error) => {
      const path = optionalObject(error)?.path;
      return Array.isArray(path) && path.includes("canceledBy");
    })
  );
}

function parseOptionalTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseQueryRules(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0,
  );
}

function extractQueueFromRules(rules: readonly string[]): string | null {
  for (const rule of rules) {
    const match = /^queue=(.+)$/.exec(rule.trim());
    if (match && match[1]) return match[1].trim();
  }
  return null;
}

function normalizeLiveJobState(raw: unknown): BuildkiteLiveJobState | null {
  if (typeof raw !== "string") return null;
  switch (raw.toLowerCase()) {
    case "running":
      return "running";
    case "scheduled":
    case "limited":
      return "scheduled";
    case "assigned":
      return "assigned";
    case "accepted":
      return "accepted";
    case "waiting":
      return "waiting";
    case "failed":
    case "broken":
      return "failed";
    case "canceled":
    case "canceling":
      return "canceled";
    case "timed_out":
    case "expired":
      return "timed_out";
    default:
      return null;
  }
}

function describeFailureReason(
  job: Record<string, unknown>,
  state: BuildkiteLiveJobState,
  exitStatus: number | null,
): string | null {
  if (state === "canceled") return "Canceled";
  if (state === "timed_out") return "Timed out";
  if (exitStatus !== null) {
    if (exitStatus === 137)
      return "Exited with status 137 (killed / out of memory)";
    if (exitStatus === 143) return "Exited with status 143 (terminated)";
    return `Exited with status ${exitStatus}`;
  }
  if (job.softFailed === true) return "Soft failed";
  if (state === "failed") return "Job failed";
  return null;
}

function optionalObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// Organization jobs filtered by state replace the REST builds list, which
// needs the `read_builds` scope. Keep the selection small: each object counts
// towards Buildkite's GraphQL complexity.
// Only finished jobs read how they ended, so the larger live pages stay cheap.
function liveJobFields(ending: boolean) {
  return `... on JobTypeCommand {
  id uuid label state passed softFailed exitStatus url agentQueryRules${ending ? " signal signalReason" : ""}
  runnableAt createdAt startedAt finishedAt canceledAt
  clusterQueue { key uuid }
  priority { number }
  step { key }
  agent { uuid name }
  build { uuid number url state${ending ? " canceledBy { name }" : ""} }
  pipeline { slug name repository { url } }
}`;
}

/** Like the old failed and canceled builds list, skip failures in builds that later passed. */
function inFailedBuild(node: unknown): boolean {
  const state = optionalObject(optionalObject(node)?.build)?.state;
  return state === "FAILED" || state === "CANCELED";
}

// Only the pools' cluster queues, so cost follows MagicKites jobs rather than the organization's.
function liveJobsQuery(filter: string, ending = false): string {
  return `query LiveJobs($slug: ID!, $queues: [ID!]!, $first: Int!, $after: String) {
  organization(slug: $slug) {
    jobs(first: $first, after: $after, type: [COMMAND], clusterQueue: $queues, ${filter}) {
      pageInfo { hasNextPage endCursor }
      edges { node { ${liveJobFields(ending)} } }
    }
  }
}`;
}

const liveJobQueuesQuery = `query LiveJobQueues($slug: ID!, $cluster: ID!) {
  organization(slug: $slug) {
    cluster(id: $cluster) { queues(first: 100) { edges { node { id uuid } } } }
  }
}`;
/** A pool's Buildkite cluster queue, by UUID. */
export interface LiveJobQueue {
  clusterId: string;
  queueId: string;
}

const runningJobsQuery = liveJobsQuery("state: [RUNNING]");
const waitingJobsQuery = liveJobsQuery(
  "state: [SCHEDULED, LIMITED, ASSIGNED, ACCEPTED, WAITING]",
);
const failedJobsQuery = liveJobsQuery(
  "state: [FINISHED, BROKEN, CANCELED, CANCELING, TIMED_OUT, EXPIRED], passed: false",
  true,
);

function parseLiveJob(
  rawJob: unknown,
  receiptOrder: number,
): BuildkiteLiveJob | null {
  const job = optionalObject(rawJob);
  if (!job) return null;
  // A failed command job finishes in the FINISHED state without passing.
  const state =
    job.state === "FINISHED"
      ? job.passed === false
        ? "failed"
        : null
      : normalizeLiveJobState(job.state);
  if (!state) return null;
  const id =
    typeof job.uuid === "string" && uuidPattern.test(job.uuid)
      ? job.uuid
      : null;
  if (!id) return null;
  const build = optionalObject(job.build);
  const pipeline = optionalObject(job.pipeline);
  const buildId =
    build && typeof build.uuid === "string" && uuidPattern.test(build.uuid)
      ? build.uuid
      : null;
  const buildNumber =
    build &&
    typeof build.number === "number" &&
    Number.isSafeInteger(build.number) &&
    build.number > 0
      ? build.number
      : null;
  const pipelineSlug =
    pipeline &&
    typeof pipeline.slug === "string" &&
    pipelineSlugPattern.test(pipeline.slug)
      ? pipeline.slug
      : null;
  if (!pipeline || !buildId || !buildNumber || !pipelineSlug) return null;

  const rules = parseQueryRules(job.agentQueryRules);
  // A cluster's default queue can have any key, even with no queue rule.
  const resolved = optionalObject(job.clusterQueue);
  const queue = optionalText(resolved?.key) ?? extractQueueFromRules(rules);
  const queueId = resolved?.uuid;
  if (
    queueId !== undefined &&
    (typeof queueId !== "string" || !uuidPattern.test(queueId))
  )
    return null;
  const agent = optionalObject(job.agent);
  const agentId =
    agent && typeof agent.uuid === "string" && uuidPattern.test(agent.uuid)
      ? agent.uuid
      : null;
  const exitNumber =
    typeof job.exitStatus === "string" && /^-?\d+$/.test(job.exitStatus)
      ? Number(job.exitStatus)
      : NaN;
  const exitStatus = Number.isSafeInteger(exitNumber) ? exitNumber : null;
  const priorityNumber = optionalObject(job.priority)?.number;
  const priority =
    typeof priorityNumber === "number" && Number.isSafeInteger(priorityNumber)
      ? priorityNumber
      : 0;
  const stepKey = optionalText(optionalObject(job.step)?.key);
  const buildWebUrl = safeBuildkiteUrl(build?.url);
  const finishedAt =
    parseOptionalTimestampMs(job.finishedAt) ??
    (state === "canceled" ? parseOptionalTimestampMs(job.canceledAt) : null);

  // Direct acquisition ignores tag rules, so require a verified queue-only request.
  const acquisitionOrder =
    job.state === "SCHEDULED" &&
    Array.isArray(job.agentQueryRules) &&
    rules.length === job.agentQueryRules.length &&
    queue !== null &&
    queueKeyPattern.test(queue) &&
    (rules.length === 0 ||
      (rules.length === 1 && rules[0] === `queue=${queue}`))
      ? receiptOrder
      : undefined;

  return {
    id,
    graphqlId: optionalText(job.id),
    buildId,
    buildNumber,
    pipelineSlug,
    pipelineName: optionalText(pipeline.name) ?? pipelineSlug,
    repository: parseRepositoryLabel(optionalObject(pipeline.repository)?.url),
    label: optionalText(job.label) ?? stepKey ?? `Job ${id.slice(0, 8)}`,
    state,
    webUrl:
      safeBuildkiteUrl(job.url) ??
      (buildWebUrl ? `${buildWebUrl}#${id}` : null),
    queue,
    ...(queueId ? { queueId: queueId.toLowerCase() } : {}),
    agentQueryRules: rules,
    ...(acquisitionOrder !== undefined ? { acquisitionOrder } : {}),
    priority,
    queuedAt:
      parseOptionalTimestampMs(job.runnableAt) ??
      parseOptionalTimestampMs(job.createdAt),
    startedAt: parseOptionalTimestampMs(job.startedAt),
    finishedAt,
    agentId,
    agentName: optionalText(agent?.name),
    exitStatus,
    failureReason:
      state === "failed" || state === "canceled" || state === "timed_out"
        ? describeFailureReason(job, state, exitStatus)
        : null,
    ...jobEnding(job),
    // The GraphQL job type has no link to the job that retried it.
    retriedInJobId: null,
    retriedInJobUrl: null,
    stepKey,
  };
}

const waitingJobStates = new Set<BuildkiteLiveJobState>([
  "scheduled",
  "assigned",
  "accepted",
  "waiting",
]);
const failedJobStates = new Set<BuildkiteLiveJobState>([
  "failed",
  "canceled",
  "timed_out",
]);

/** A job reference from an agent's REST `job`, or null when its build URL doesn't name the pipeline and build. */
function agentJobRef(value: unknown): BuildkiteJobRef | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const job = value as Record<string, unknown>;
  const build =
    typeof job.build_url === "string"
      ? /\/pipelines\/([^/]+)\/builds\/([1-9]\d{0,15})$/.exec(job.build_url)
      : null;
  if (
    typeof job.id !== "string" ||
    !uuidPattern.test(job.id) ||
    !build?.[1] ||
    !pipelineSlugPattern.test(build[1]) ||
    !Number.isSafeInteger(Number(build[2]))
  )
    return null;
  return {
    pipelineSlug: build[1],
    buildNumber: Number(build[2]),
    jobId: job.id,
    ...(typeof job.graphql_id === "string" && job.graphql_id
      ? { graphqlId: job.graphql_id }
      : {}),
  };
}

function parseRegistration(value: unknown): BuildkiteRegistration {
  const entry = object(value);
  const tags = entry.meta_data;
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    throw new ProviderError("invalid-response");
  }
  const id = uuid(entry.id);
  const graphqlId =
    entry.graphql_id == null
      ? deriveAgentGraphqlId(id)
      : text(entry.graphql_id);
  const job = agentJobRef(entry.job);
  return {
    id,
    graphqlId,
    name: text(entry.name),
    queue: entry.queue == null ? null : text(entry.queue),
    connectionState: connectionState(entry.connection_state),
    bunnyAppId: runnerTag(tags, "bunny-app-id"),
    bunnyPodId: runnerTag(tags, "bunny-pod-id"),
    bunnyRegion: runnerTag(tags, "bunny-region"),
    runnerRelease: runnerTag(tags, "runner-release"),
    jobId: entry.job == null ? null : uuid(object(entry.job).id),
    ...(job ? { job } : {}),
    lastJobFinishedAt: timestamp(entry.last_job_finished_at),
  };
}

function nextPage(
  link: string | null,
  request: URL,
  currentPage: number,
): number | null {
  if (!link) return null;
  let nextHref: string | undefined;
  // Commas in URI targets or quoted parameters are part of the same link.
  const links = link.matchAll(
    /(?:^|,)\s*<([^>]*)>((?:[^",]|"(?:[^"\\]|\\.)*")*)/g,
  );
  for (const [, href, parameters] of links) {
    const attributes = (parameters ?? "").matchAll(
      /;\s*([^\s=;]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]+)))?/g,
    );
    const rel = [...attributes].find(
      ([, name]) => name?.toLowerCase() === "rel",
    );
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
    target.username ||
    target.password ||
    target.hash ||
    queueIds.length > 1 ||
    (queueIds.length === 1 &&
      queueIds[0] !== request.searchParams.get("cluster_queue_id")) ||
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
    if (
      headers.get(quota + "-Remaining") !== "0" &&
      !headers.has(quota + "-Warning")
    )
      continue;
    const reset = headers.get(quota + "-Reset");
    if (reset === null || !/^\d+$/.test(reset)) continue;
    const resetMs = Number(reset) * 1_000;
    if (Number.isSafeInteger(resetMs))
      delayMs = Math.max(delayMs ?? 0, resetMs);
  }
  return delayMs;
}

function parseActivity(
  agent: Record<string, unknown>,
  state: ConnectionState,
): BuildkiteActivity {
  if (typeof agent.isRunningJob !== "boolean")
    throw new ProviderError("invalid-response");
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

export type AgentTokenWarningCode =
  | "token-unverified"
  | "token-missing-run-jobs"
  | "queue-dispatch-paused"
  | "token-ip-allow-list";

export interface AgentTokenWarningDetail {
  code: AgentTokenWarningCode;
  message: string;
}

export type QueueTokenPurpose = "queue-move" | "queue-repair";

export interface AgentTokenPreflight {
  status: "verified" | "unverified";
  /** Positive evidence from a strict check. An ordinary verified token can allow other queues. */
  queueMoveReady?: true;
  /** A repair may be verified while the operator is holding dispatch. */
  queueRepairReady?: true;
  warnings: string[];
  warningDetails?: AgentTokenWarningDetail[];
}

type AgentTokenRejection = {
  status: "rejected";
  code: string;
  field: "agentToken" | "queueId" | "queueKey";
  message: string;
};

function tokenRejection(
  code: string,
  message: string,
  field: AgentTokenRejection["field"] = "agentToken",
): AgentTokenRejection {
  return { status: "rejected", code, field, message };
}

function tokenLookupUnavailable(result: unknown) {
  return (
    result === null ||
    (result instanceof ProviderError &&
      (result.kind === "rate-limited" ||
        result.kind === "unavailable" ||
        result.kind === "invalid-response"))
  );
}

function retryTokenCheck() {
  return tokenRejection(
    "agent-token-queue-unavailable",
    "Buildkite could not verify the agent token’s queue access. Try again when the service is available.",
  );
}

const registrationWarning =
  "Agent token is unverified. The first runner registration is the real check. Wait for one runner to register before scaling out. A 401 can mean the queue denied access or the token is bad. A “failed to connect” error can mean the queue is missing. For IP restriction errors, check the runner container’s egress against the token’s allow list.";

function identityField(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function tokenTimestamp(value: unknown): number | null | undefined {
  if (value == null) return null;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

const unclusteredTokenTypes =
  /^(?:unclustered|legacy|organization)(?:_agent)?(?:_token)?$/;
const clusterTokenTypes =
  /^(?:(?:scoped_)?cluster(?:ed)?|scoped|(?:organization_)?queue)(?:_agent)?(?:_token)?$/;

export interface ListAgentsOptions {
  signal?: AbortSignal;
  /** Maximum time allowed for page 1. Defaults to 2_000ms. */
  firstPageTimeoutMs?: number;
  /** Overall interactive budget across pages. Defaults to 4_000ms. */
  totalBudgetMs?: number;
  /** Maximum pages fetched interactively before continuing in background. */
  maxPages?: number;
  /** Called before returning a partial list or starting the remaining pages. */
  onPartial?: () => void;
  /** Pagination stopped without a complete roster. */
  onBackgroundError?: () => void;
  /** Invoked when remaining pages complete in the background to warm cache. */
  onBackgroundComplete?: (registrations: BuildkiteRegistration[]) => void;
}

export class BuildkiteReadClient {
  readonly #organization: string;
  readonly #agentsUrl: URL;
  readonly #fetch: ProviderFetch;
  readonly #http: ReturnType<typeof providerHttp>;
  readonly #headers: Headers;
  readonly #tokenReadTimeoutMs: number;
  #graphQLReserveUntil = 0;
  #recentFailed: { at: number; queues: string; nodes: unknown[] } | null = null;
  /** Cluster queue UUIDs to their GraphQL IDs, which never change. */
  readonly #clusterQueueIds = new Map<string, string>();
  readonly #queueIds = new Map<
    string,
    { id: string; key: string; expires: number }
  >();

  constructor({
    organization,
    token,
    meter,
    fetch = globalThis.fetch,
    tokenReadTimeoutMs: timeout = tokenReadTimeoutMs,
  }: BuildkiteReadOptions) {
    if (
      typeof organization !== "string" ||
      !organizationPattern.test(organization) ||
      typeof token !== "string" ||
      !/^[\x21-\x7e]+$/.test(token)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#organization = organization;
    this.#agentsUrl = new URL(
      `/v2/organizations/${organization}/agents`,
      restOrigin,
    );
    this.#fetch = fetch;
    this.#http = providerHttp(meter);
    this.#headers = new Headers({
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    });
    this.#tokenReadTimeoutMs = timeout;
  }

  async #getQueue(
    clusterId: string,
    queueId: string,
    signal?: AbortSignal,
    purpose: "setup" | "fleet" = "setup",
  ) {
    if (!uuidPattern.test(clusterId) || !uuidPattern.test(queueId))
      throw new ProviderError("invalid-request");
    const url = new URL(
      `/v2/organizations/${this.#organization}/clusters/${clusterId}/queues/${queueId}`,
      restOrigin,
    );
    const queue = object(
      await this.#http.readJson({
        purpose,
        url,
        headers: this.#headers,
        fetch: this.#fetch,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
        signal,
      }),
    );
    if (text(queue.id).toLowerCase() !== queueId.toLowerCase())
      throw new ProviderError("invalid-response");
    return queue;
  }

  async getQueueKey(
    clusterId: string,
    queueId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const queue = await this.#getQueue(clusterId, queueId, signal);
    return text(queue.key);
  }

  async #queueNode(
    clusterId: string,
    queueId: string,
    demand: boolean,
    signal?: AbortSignal,
  ) {
    const purpose = demand ? "fleet" : "setup";
    const cacheKey = clusterId + "/" + queueId;
    let identity = demand ? this.#queueIds.get(cacheKey) : undefined;
    if (!identity || identity.expires <= Date.now()) {
      const queue = await this.#getQueue(clusterId, queueId, signal, purpose);
      identity = {
        id: text(queue.graphql_id),
        key: text(queue.key),
        expires: Date.now() + 300_000,
      };
    }
    const { id, key } = identity;
    const envelope = object(
      await this.#http.readJson({
        purpose,
        api: "GraphQL",
        url: new URL(graphQLEndpoint),
        headers: this.#headers,
        fetch: this.#fetchGraphQL,
        signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
        body: {
          query: demand
            ? `query QueueDemand($id: ID!) {
          node(id: $id) { ... on ClusterQueue {
            id uuid key hosted dispatchPaused metrics { timestamp waitingJobsCount runningJobsCount }
          } }
        }`
            : `query QueueSetup($id: ID!) {
          node(id: $id) { ... on ClusterQueue { id uuid key hosted dispatchPaused useGithubAppToken } }
        }`,
          variables: { id },
        },
      }),
    );
    if (envelope.errors !== undefined)
      throw new ProviderError("invalid-response");
    const node = object(object(envelope.data).node);
    if (
      node.id !== id ||
      uuid(node.uuid).toLowerCase() !== queueId.toLowerCase() ||
      node.key !== key ||
      typeof node.hosted !== "boolean" ||
      typeof node.dispatchPaused !== "boolean"
    ) {
      this.#queueIds.delete(cacheKey);
      throw new ProviderError("invalid-response");
    }
    if (demand) {
      if (this.#queueIds.size >= 256)
        this.#queueIds.delete(this.#queueIds.keys().next().value!);
      this.#queueIds.set(cacheKey, identity);
    }
    return {
      metrics: node.metrics,
      useGithubAppToken: node.useGithubAppToken,
      key: text(node.key),
      hosted: node.hosted,
      dispatchPaused: node.dispatchPaused,
    };
  }

  async getQueueSetup(
    clusterId: string,
    queueId: string,
    signal?: AbortSignal,
  ) {
    const { key, hosted, dispatchPaused, useGithubAppToken } =
      await this.#queueNode(clusterId, queueId, false, signal);
    if (typeof useGithubAppToken !== "boolean")
      throw new ProviderError("invalid-response");
    return { key, hosted, dispatchPaused, useGithubAppToken };
  }

  async getQueueDemand(
    { clusterId, queueId, queueKey }: BuildkitePoolQueue,
    signal?: AbortSignal,
  ) {
    const node = await this.#queueNode(clusterId, queueId, true, signal);
    if (node.key !== queueKey || node.hosted || node.dispatchPaused)
      throw new ProviderError("invalid-response");
    const {
      timestamp,
      waitingJobsCount: waiting,
      runningJobsCount: running,
    } = object(node.metrics);
    const at = tokenTimestamp(timestamp);
    if (
      at == null ||
      typeof waiting !== "number" ||
      typeof running !== "number" ||
      !Number.isSafeInteger(waiting) ||
      !Number.isSafeInteger(running) ||
      waiting < 0 ||
      running < 0 ||
      !Number.isSafeInteger(waiting + running)
    )
      throw new ProviderError("invalid-response");
    return { at, jobs: waiting + running };
  }

  async getAccessTokenScopes(signal?: AbortSignal): Promise<string[]> {
    const token = object(
      await this.#http.readJson({
        purpose: "setup",
        url: new URL("/v2/access-token", restOrigin),
        headers: this.#headers,
        fetch: this.#fetch,
        signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      }),
    );
    if (!Array.isArray(token.scopes))
      throw new ProviderError("invalid-response");
    return token.scopes.map(text);
  }

  async checkGitHubCodeAccess(
    repository: string,
    signal?: AbortSignal,
  ): Promise<
    "available" | "missing-provider" | "missing-repository" | "unverified"
  > {
    if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository))
      throw new ProviderError("invalid-request");
    const collection = `/v2/organizations/${this.#organization}/repository_connections`;
    const read = (url: URL) =>
      this.#http.readJson({
        purpose: "setup",
        url,
        headers: this.#headers,
        fetch: this.#fetch,
        signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      });
    const response = await read(new URL(collection, restOrigin));
    if (!Array.isArray(response)) throw new ProviderError("invalid-response");
    const connections = response.map((entry) => {
      const connection = object(entry);
      return { id: uuid(connection.id), type: text(connection.type) };
    });
    const eligible = connections.filter(
      ({ type }) => type === "github_code_access_app",
    );
    // The REST schema lists a legacy GitHub App type without a code-access guarantee.
    let unverified = connections.some(({ type }) => type === "github_app");
    for (const { id } of eligible) {
      const url = new URL(`${collection}/${id}/repositories`, restOrigin);
      url.searchParams.set("repository", repository);
      let repositories: unknown;
      try {
        repositories = await read(url);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.status !== 422)
          throw error;
        unverified = true;
        continue;
      }
      if (!Array.isArray(repositories))
        throw new ProviderError("invalid-response");
      if (
        repositories.some(
          (entry) =>
            text(object(entry).full_name).toLowerCase() ===
            repository.toLowerCase(),
        )
      ) {
        return "available";
      }
    }
    if (unverified) return "unverified";
    return eligible.length ? "missing-repository" : "missing-provider";
  }

  async listClusters(signal?: AbortSignal): Promise<BuildkiteClusterChoice[]> {
    const url = new URL(
      `/v2/organizations/${this.#organization}/clusters`,
      restOrigin,
    );
    return this.#list(
      url,
      (entry) => {
        const cluster = object(entry);
        const id = text(cluster.id);
        if (!uuidPattern.test(id)) throw new ProviderError("invalid-response");
        return { id, name: text(cluster.name) };
      },
      signal,
    );
  }

  async listQueues(
    clusterId: string,
    signal?: AbortSignal,
  ): Promise<BuildkiteQueueChoice[]> {
    if (!uuidPattern.test(clusterId))
      throw new ProviderError("invalid-request");
    const url = new URL(
      `/v2/organizations/${this.#organization}/clusters/${clusterId}/queues`,
      restOrigin,
    );
    const queues = await this.#list(
      url,
      (entry) => {
        const queue = object(entry);
        return {
          id: uuid(queue.id),
          key: text(queue.key),
          hosted: queue.hosted === true,
        };
      },
      signal,
    );
    return queues
      .filter(({ key, hosted }) => !hosted && queueKeyPattern.test(key))
      .map(({ id, key }) => ({ id, key }));
  }

  /** Read the organization from a live jobs GraphQL query. */
  async #liveJobsOrganization(
    query: string,
    variables: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>> {
    const envelope = object(
      await this.#http.readJson({
        purpose: "jobs",
        api: "GraphQL",
        url: new URL(graphQLEndpoint),
        headers: this.#headers,
        fetch: this.#fetchGraphQL,
        signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
        body: { query, variables: { slug: this.#organization, ...variables } },
      }),
    );
    if (
      envelope.errors !== undefined &&
      !onlyCancelActorErrors(envelope.errors)
    )
      throw new ProviderError("invalid-response");
    const organization = object(envelope.data).organization;
    // The organization is hidden from tokens that can't read it.
    if (organization === null) throw new ProviderError("not-found");
    return object(organization);
  }

  /** GraphQL IDs of the pools' cluster queues. Queues Buildkite doesn't list are left out. */
  async #liveJobQueueIds(
    queues: readonly LiveJobQueue[],
    signal: AbortSignal | undefined,
  ): Promise<string[]> {
    const clusters = new Set(
      queues
        .filter(
          ({ queueId }) => !this.#clusterQueueIds.has(queueId.toLowerCase()),
        )
        .map(({ clusterId }) => clusterId),
    );
    const listed = await Promise.all(
      [...clusters].map((cluster) =>
        this.#liveJobsOrganization(liveJobQueuesQuery, { cluster }, signal),
      ),
    );
    for (const organization of listed) {
      const edges = optionalObject(
        optionalObject(organization.cluster)?.queues,
      )?.edges;
      for (const edge of Array.isArray(edges) ? edges : []) {
        const node = optionalObject(optionalObject(edge)?.node);
        const id = optionalText(node?.id);
        if (id && typeof node?.uuid === "string" && uuidPattern.test(node.uuid))
          this.#clusterQueueIds.set(node.uuid.toLowerCase(), id);
      }
    }
    return [
      ...new Set(
        queues.flatMap(
          ({ queueId }) =>
            this.#clusterQueueIds.get(queueId.toLowerCase()) ?? [],
        ),
      ),
    ].toSorted();
  }

  /**
   * Read running, waiting and recent failed or canceled command jobs in the
   * given cluster queues through GraphQL. Bounded cursor pages for waiting
   * jobs still surface the oldest waiting job when more than one page is
   * queued. Recent failures are reused for a minute. Unless forced, a read
   * waits while the GraphQL quota is near its reserve so scaling reads keep
   * their budget.
   */
  async listLiveJobs(options: {
    queues: readonly LiveJobQueue[];
    signal?: AbortSignal;
    limit?: number;
    maxScheduledPages?: number;
    force?: boolean;
  }): Promise<BuildkiteLiveJobsSnapshot> {
    const reserveWaitMs = this.#graphQLReserveUntil - Date.now();
    if (!options.force && reserveWaitMs > 0)
      throw new ProviderError("rate-limited", undefined, reserveWaitMs);
    const limit = Math.max(1, Math.min(options.limit ?? pageSize, pageSize));
    const maxScheduledPages = Math.max(
      1,
      Math.min(options.maxScheduledPages ?? 5, 10),
    );
    const queues = await this.#liveJobQueueIds(options.queues, options.signal);
    if (queues.length === 0)
      return { running: [], waiting: [], recentFailed: [] };
    const queueKey = queues.join(",");

    const readJobsPaged = async (
      query: string,
      first: number,
      maxPages: number,
    ): Promise<unknown[]> => {
      const nodes: unknown[] = [];
      let after: string | undefined;
      for (let page = 0; page < maxPages; page++) {
        const organization = await this.#liveJobsOrganization(
          query,
          { queues, first, ...(after === undefined ? {} : { after }) },
          options.signal,
        );
        const connection = object(organization.jobs);
        const { edges } = connection;
        const { hasNextPage, endCursor } = object(connection.pageInfo);
        if (
          !Array.isArray(edges) ||
          edges.length > first ||
          typeof hasNextPage !== "boolean"
        )
          throw new ProviderError("invalid-response");
        for (const edge of edges) nodes.push(optionalObject(edge)?.node);
        if (!hasNextPage) break;
        if (typeof endCursor !== "string" || !endCursor || endCursor === after)
          throw new ProviderError("invalid-response");
        after = endCursor;
      }
      return nodes;
    };

    const cachedFailed = this.#recentFailed;
    const [runningJobs, waitingJobs, failedJobs] = await Promise.all([
      readJobsPaged(runningJobsQuery, limit, Math.min(maxScheduledPages, 3)),
      readJobsPaged(waitingJobsQuery, limit, maxScheduledPages),
      !options.force &&
      cachedFailed?.queues === queueKey &&
      Date.now() - cachedFailed.at < recentFailedTtlMs
        ? cachedFailed.nodes
        : readJobsPaged(failedJobsQuery, Math.min(limit, 30), 1).then(
            (nodes) => {
              const failed = nodes.filter(inFailedBuild);
              this.#recentFailed = {
                at: Date.now(),
                queues: queueKey,
                nodes: failed,
              };
              return failed;
            },
            () => [] as unknown[],
          ),
    ]);

    const seen = new Map<string, BuildkiteLiveJob>();
    for (const rawJob of [...runningJobs, ...waitingJobs, ...failedJobs]) {
      const parsed = parseLiveJob(rawJob, seen.size);
      if (parsed && !seen.has(parsed.id)) seen.set(parsed.id, parsed);
    }

    const running: BuildkiteLiveJob[] = [];
    const waiting: BuildkiteLiveJob[] = [];
    const recentFailed: BuildkiteLiveJob[] = [];
    for (const job of seen.values()) {
      if (job.state === "running") running.push(job);
      else if (waitingJobStates.has(job.state)) waiting.push(job);
      else if (failedJobStates.has(job.state)) recentFailed.push(job);
    }

    running.sort(
      (a, b) =>
        (a.startedAt ?? Number.MAX_SAFE_INTEGER) -
          (b.startedAt ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id),
    );
    waiting.sort(
      (a, b) =>
        b.priority - a.priority ||
        (a.queuedAt ?? Number.MAX_SAFE_INTEGER) -
          (b.queuedAt ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
    );
    recentFailed.sort(
      (a, b) =>
        (b.finishedAt ?? 0) - (a.finishedAt ?? 0) || a.id.localeCompare(b.id),
    );

    return {
      running,
      waiting,
      recentFailed: recentFailed.slice(0, 50),
    };
  }

  /** Check a pasted agent token without registering an agent or using the manager's credentials on the Agent API. */
  async preflightAgentToken(
    agentToken: string,
    { clusterId, queueId, queueKey }: BuildkitePoolQueue,
    signal: AbortSignal,
    now = Date.now,
    purpose?: QueueTokenPurpose,
  ): Promise<AgentTokenPreflight | AgentTokenRejection> {
    const identityRead = this.#http
      .readJson({
        url: new URL("/v3/token", agentOrigin),
        headers: { Authorization: `Token ${agentToken}` },
        purpose: "setup",
        fetch: this.#fetch,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(this.#tokenReadTimeoutMs),
        ]),
        retry: false,
        successStatus: 200,
      })
      .then(object)
      .catch((error: unknown) =>
        error instanceof ProviderError ? error : null,
      );
    const queueRead = this.#getQueue(clusterId, queueId, signal)
      .then((queue) => ({
        key: text(queue.key),
        hosted: queue.hosted,
        hostedAgents: queue.hosted_agents,
        dispatchPaused: queue.dispatch_paused,
      }))
      .catch((error: unknown) =>
        error instanceof ProviderError ? error : null,
      );
    const [identityResult, queue] = await Promise.all([
      identityRead,
      queueRead,
    ]);

    if (
      identityResult instanceof ProviderError &&
      (identityResult.status === 401 || identityResult.status === 403)
    ) {
      return tokenRejection(
        `agent-token-auth-${identityResult.status}`,
        `Buildkite rejected the agent token (HTTP ${identityResult.status}). Check the token value and its IP allow list.`,
      );
    }
    if (purpose && tokenLookupUnavailable(identityResult))
      return retryTokenCheck();
    const identity =
      identityResult instanceof ProviderError ? null : identityResult;
    const tokenType =
      typeof identity?.token_type === "string"
        ? identity.token_type.toLowerCase()
        : "";
    if (unclusteredTokenTypes.test(tokenType)) {
      return tokenRejection(
        "agent-token-unclustered",
        "Buildkite identified a legacy or unclustered agent token. Use a token for the selected cluster.",
      );
    }
    const organization = identityField(
      identity?.organization_slug,
      organizationPattern,
    );
    const cluster = identityField(identity?.cluster_uuid, uuidPattern);
    const identityQueueId = identity?.organization_queue_uuid;
    const identityQueueKey = identity?.organization_queue_key;
    const tokenQueueId = identityField(identityQueueId, uuidPattern);
    const tokenQueueKey = identityField(identityQueueKey, queueKeyPattern);
    if (
      organization &&
      organization.toLowerCase() !== this.#organization.toLowerCase()
    ) {
      return tokenRejection(
        "agent-token-organization-mismatch",
        "The agent token belongs to a different Buildkite organization.",
      );
    }
    if (cluster && cluster.toLowerCase() !== clusterId.toLowerCase()) {
      return tokenRejection(
        "agent-token-cluster-mismatch",
        "The agent token belongs to a different Buildkite cluster.",
      );
    }
    if (
      (tokenQueueId && tokenQueueId.toLowerCase() !== queueId.toLowerCase()) ||
      (tokenQueueKey && tokenQueueKey !== queueKey)
    ) {
      return tokenRejection(
        "agent-token-queue-mismatch",
        "The agent token belongs to a different Buildkite queue.",
      );
    }
    if (!queue || queue instanceof ProviderError) {
      if (queue?.kind === "not-found") {
        return tokenRejection(
          "agent-token-queue-missing",
          "The selected Buildkite queue was not found in the cluster.",
          "queueId",
        );
      }
      return tokenRejection(
        "agent-token-queue-unavailable",
        "The manager could not verify the Buildkite queue. Check the manager’s API access to the cluster and try again.",
        "queueId",
      );
    }
    if (queue.key !== queueKey) {
      return tokenRejection(
        "agent-token-queue-key-mismatch",
        "The selected Buildkite queue key does not match that queue.",
        "queueKey",
      );
    }
    if (queue.hosted === true || queue.hostedAgents != null) {
      return tokenRejection(
        "agent-token-queue-hosted",
        "The selected queue is Buildkite-hosted. Choose a self-hosted queue.",
        "queueId",
      );
    }
    // The REST API can omit hosted for a self-hosted queue.
    if (queue.hosted !== false && queue.hosted !== undefined) {
      return tokenRejection(
        "agent-token-queue-unavailable",
        "The manager could not verify that the selected Buildkite queue is self-hosted.",
        "queueId",
      );
    }

    if (purpose === "queue-move" && queue.dispatchPaused !== false) {
      return tokenRejection(
        "agent-token-queue-dispatch",
        "Enable job dispatch on the destination queue and verify that Buildkite reports it as enabled.",
        "queueId",
      );
    }

    const warningDetails: AgentTokenWarningDetail[] = [];
    const warn = (code: AgentTokenWarningCode, message: string) => {
      warningDetails.push({ code, message });
    };
    if (queue.dispatchPaused === true)
      warn(
        "queue-dispatch-paused",
        "Job dispatch is paused for the selected Buildkite queue.",
      );
    const id = identityField(identity?.uuid, uuidPattern);
    const identityVerified = !!(
      id &&
      organization &&
      cluster &&
      clusterTokenTypes.test(tokenType) &&
      (identityQueueId == null || identityQueueId === "" || tokenQueueId) &&
      (identityQueueKey == null || identityQueueKey === "" || tokenQueueKey)
    );
    if (!identityVerified)
      warn(
        "token-unverified",
        "The manager could not verify the agent token’s identity with Buildkite.",
      );

    let scopeVerified = false;
    let exclusiveJobAccess = false;
    if (id) {
      const url = new URL(
        `/v2/organizations/${this.#organization}/clusters/${clusterId}/tokens/${id}`,
        restOrigin,
      );
      // Buildkite otherwise returns 404 for revoked tokens.
      url.searchParams.set("include_revoked", "true");
      // Buildkite can hide token details without the relevant cluster permissions.
      const scopeResult = await this.#http
        .readJson({
          purpose: "setup",
          url,
          headers: this.#headers,
          fetch: this.#fetch,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(this.#tokenReadTimeoutMs),
          ]),
          retry: false,
          successStatus: 200,
        })
        .then(object)
        .catch((error: unknown) =>
          error instanceof ProviderError ? error : null,
        );
      if (purpose && tokenLookupUnavailable(scopeResult))
        return retryTokenCheck();
      const scope = scopeResult instanceof ProviderError ? null : scopeResult;
      if (
        scope &&
        identityField(scope.id, uuidPattern)?.toLowerCase() === id.toLowerCase()
      ) {
        const revokedAt = tokenTimestamp(scope.revoked_at);
        const accessRevokedAt = tokenTimestamp(scope.agent_access_revoked_at);
        if (
          typeof revokedAt === "number" ||
          typeof accessRevokedAt === "number"
        ) {
          return tokenRejection(
            "agent-token-revoked",
            "The Buildkite agent token has been revoked.",
          );
        }
        const expiresAt = tokenTimestamp(scope.expires_at);
        if (typeof expiresAt === "number" && expiresAt <= now()) {
          return tokenRejection(
            "agent-token-expired",
            "The Buildkite agent token has expired.",
          );
        }
        const allowedQueues =
          scope.allow_all_queues === false &&
          Array.isArray(scope.allowed_queue_ids) &&
          scope.allowed_queue_ids.every(
            (id) => typeof id === "string" && uuidPattern.test(id),
          )
            ? scope.allowed_queue_ids
            : null;
        if (
          allowedQueues &&
          !allowedQueues.some(
            (id) => id.toLowerCase() === queueId.toLowerCase(),
          )
        ) {
          return tokenRejection(
            "agent-token-queue-denied",
            "The Buildkite agent token does not allow the selected queue.",
          );
        }
        const permissions =
          Array.isArray(scope.permissions) &&
          scope.permissions.every((value) => typeof value === "string")
            ? scope.permissions
            : null;
        if (permissions && !permissions.includes("run_jobs")) {
          warn(
            "token-missing-run-jobs",
            "The Buildkite agent token lacks the run_jobs permission.",
          );
        }
        const ipAllowList =
          typeof scope.allowed_ip_addresses === "string"
            ? scope.allowed_ip_addresses.trim()
            : "";
        if (ipAllowList && !ipAllowList.split(/[\s,]+/).includes("0.0.0.0/0")) {
          warn(
            "token-ip-allow-list",
            "The runner container’s egress must be inside the Buildkite agent token’s IP allow list.",
          );
        }
        exclusiveJobAccess =
          allowedQueues?.length === 1 &&
          permissions?.includes("run_jobs") === true;
        scopeVerified =
          (scope.allow_all_queues === true || allowedQueues !== null) &&
          permissions !== null &&
          revokedAt !== undefined &&
          accessRevokedAt !== undefined &&
          expiresAt !== undefined &&
          (scope.allowed_ip_addresses == null ||
            typeof scope.allowed_ip_addresses === "string");
      }
    }
    if (purpose && !(identityVerified && scopeVerified && exclusiveJobAccess)) {
      return tokenRejection(
        "agent-token-queue-scope-required",
        "Use a verified Buildkite token with run_jobs permission and access to the destination queue only. Check the manager’s access to token details.",
      );
    }
    if (!scopeVerified)
      warn(
        "token-unverified",
        "The manager could not verify the agent token’s restrictions with Buildkite.",
      );
    if (identityVerified && scopeVerified) {
      const warnings = warningDetails.map(({ message }) => message);
      return {
        status: "verified",
        warnings,
        ...(warningDetails.length ? { warningDetails } : {}),
        ...(purpose === "queue-move" ? { queueMoveReady: true } : {}),
        ...(purpose === "queue-repair" ? { queueRepairReady: true } : {}),
      };
    }
    const allDetails: AgentTokenWarningDetail[] = [
      { code: "token-unverified", message: registrationWarning },
      ...warningDetails,
    ];
    return {
      status: "unverified",
      warnings: allDetails.map(({ message }) => message),
      warningDetails: allDetails,
    };
  }

  /** A paged observation of the queue. Use reconcileAgents to check missing known IDs. */
  async listAgents(
    queueId: string,
    signalOrOptions?: AbortSignal | ListAgentsOptions,
  ): Promise<BuildkiteRegistration[]> {
    if (!uuidPattern.test(queueId)) throw new ProviderError("invalid-request");
    const url = new URL(this.#agentsUrl);
    url.searchParams.set("cluster_queue_id", queueId);
    const options: ListAgentsOptions =
      signalOrOptions instanceof AbortSignal
        ? { signal: signalOrOptions }
        : (signalOrOptions ?? {});
    const callerSignal = options.signal;
    const bounded =
      options.firstPageTimeoutMs !== undefined ||
      options.totalBudgetMs !== undefined ||
      options.maxPages !== undefined ||
      options.onBackgroundComplete !== undefined;
    // Control-loop and engine callers opt out of tight interactive budgets so pause/resume
    // readback always receives complete queue pagination with the standard transport timeout.
    if (!bounded)
      return this.#list(url, parseRegistration, callerSignal, "fleet");

    const firstPageTimeoutMs =
      options.firstPageTimeoutMs ?? defaultFirstPageTimeoutMs;
    const totalBudgetMs = options.totalBudgetMs ?? defaultListTotalBudgetMs;
    const interactiveMaxPages =
      options.maxPages ??
      (options.onBackgroundComplete
        ? defaultInteractiveListPages
        : maxListPages);
    const deadline = performance.now() + totalBudgetMs;

    url.searchParams.set("per_page", String(pageSize));
    const entries = new Map<string, BuildkiteRegistration>();
    let page: number | null = 1;
    let fetched = 0;

    const continueInBackground = (startPage: number) => {
      options.onPartial?.();
      if (!options.onBackgroundComplete || callerSignal?.aborted) {
        options.onBackgroundError?.();
        return;
      }
      const notify = options.onBackgroundComplete;
      const bgUrl = new URL(url);
      const bgEntries = new Map(entries);
      const bgSignal = AbortSignal.timeout(backgroundListBudgetMs);
      void (async () => {
        let next: number | null = startPage;
        while (next !== null && !bgSignal.aborted) {
          bgUrl.searchParams.set("page", String(next));
          const { data, headers } = await this.#http.readResponse({
            purpose: "fleet",
            url: bgUrl,
            headers: this.#headers,
            fetch: this.#fetch,
            signal: bgSignal,
            getRateLimitDelayMs: buildkiteRateLimitDelayMs,
            retry: false,
          });
          if (!Array.isArray(data)) throw new ProviderError("invalid-response");
          for (const entry of data) {
            const parsed = parseRegistration(entry);
            if (bgEntries.has(parsed.id))
              throw new ProviderError("invalid-response");
            bgEntries.set(parsed.id, parsed);
          }
          next = nextPage(headers.get("Link"), bgUrl, next);
        }
        if (next !== null) throw new ProviderError("unavailable");
        notify([...bgEntries.values()]);
      })().catch(() => options.onBackgroundError?.());
    };

    while (page !== null) {
      if (callerSignal?.aborted) throw new ProviderError("unavailable");
      const remaining = deadline - performance.now();
      if (fetched > 0 && (fetched >= interactiveMaxPages || remaining <= 0)) {
        continueInBackground(page);
        break;
      }
      const pageTimeout =
        fetched === 0 ? Math.min(firstPageTimeoutMs, totalBudgetMs) : remaining;
      if (pageTimeout <= 0) {
        if (fetched > 0) {
          continueInBackground(page);
          break;
        }
        throw new ProviderError("unavailable");
      }
      const currentPage = page;
      url.searchParams.set("page", String(currentPage));
      const budgetSignal = AbortSignal.timeout(
        Math.max(1, Math.floor(pageTimeout)),
      );
      const pageSignal = callerSignal
        ? AbortSignal.any([callerSignal, budgetSignal])
        : budgetSignal;
      try {
        const { data, headers } = await this.#http.readResponse({
          purpose: "fleet",
          url,
          headers: this.#headers,
          fetch: this.#fetch,
          signal: pageSignal,
          getRateLimitDelayMs: buildkiteRateLimitDelayMs,
        });
        if (!Array.isArray(data)) throw new ProviderError("invalid-response");
        for (const entry of data) {
          const parsed = parseRegistration(entry);
          if (entries.has(parsed.id))
            throw new ProviderError("invalid-response");
          entries.set(parsed.id, parsed);
        }
        fetched++;
        // Follow the documented page number but never replay URLs or credentials from the header.
        page = nextPage(headers.get("Link"), url, currentPage);
      } catch (error) {
        // If page 2+ exceeded the interactive budget (not caller abort or auth/invalid error),
        // return what we have and finish remaining pages in the background.
        if (
          fetched > 0 &&
          !callerSignal?.aborted &&
          budgetSignal.aborted &&
          error instanceof ProviderError &&
          error.kind === "unavailable"
        ) {
          continueInBackground(currentPage);
          break;
        }
        throw error;
      }
    }
    return [...entries.values()];
  }

  async #list<T extends { id: string }>(
    url: URL,
    parse: (entry: unknown) => T,
    signal?: AbortSignal,
    purpose: "setup" | "fleet" = "setup",
  ): Promise<T[]> {
    url.searchParams.set("per_page", String(pageSize));
    const entries = new Map<string, T>();
    let page: number | null = 1;
    while (page !== null) {
      url.searchParams.set("page", String(page));
      const { data, headers } = await this.#http.readResponse({
        purpose,
        url,
        headers: this.#headers,
        fetch: this.#fetch,
        signal,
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

  async getAgent(
    agentId: string,
    signal?: AbortSignal,
  ): Promise<BuildkiteRegistration> {
    if (!uuidPattern.test(agentId)) throw new ProviderError("invalid-request");
    const url = new URL(`${this.#agentsUrl.href}/${agentId}`);
    const agent = parseRegistration(
      await this.#http.readJson({
        purpose: "fleet",
        url,
        headers: this.#headers,
        fetch: this.#fetch,
        signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      }),
    );
    if (agent.id !== agentId) throw new ProviderError("invalid-response");
    return agent;
  }

  /**
   * Read missing known IDs directly. Direct reads establish registration state.
   * The lookup can return agents outside the queue, and null means HTTP 404.
   */
  async reconcileAgents(
    queueId: string,
    knownAgentIds: readonly string[],
  ): Promise<{
    listed: BuildkiteRegistration[];
    directlyChecked: ReadonlyMap<string, BuildkiteRegistration | null>;
  }> {
    const listed = await this.listAgents(queueId);
    const listedIds = new Set(listed.map(({ id }) => id));
    const missing = [...new Set(knownAgentIds)].filter(
      (id) => !listedIds.has(id),
    );
    const directlyChecked = new Map<string, BuildkiteRegistration | null>();
    for (let offset = 0; offset < missing.length; offset += 6) {
      await Promise.all(
        missing.slice(offset, offset + 6).map(async (id) => {
          try {
            directlyChecked.set(id, await this.getAgent(id));
          } catch (error) {
            if (!(error instanceof ProviderError) || error.kind !== "not-found")
              throw error;
            directlyChecked.set(id, null);
          }
        }),
      );
    }
    return { listed, directlyChecked };
  }

  // Optional analytics and routine live jobs reads wait when GraphQL reports that either quota reserve is low.
  #fetchGraphQL: ProviderFetch = async (url, init) => {
    const response = await this.#fetch(url, init);
    let waitMs =
      response.status === 429
        ? (buildkiteRateLimitDelayMs(response.headers) ?? 300_000)
        : 0;
    for (const [scope, reserve] of [
      ["RateLimit-User", 1_000],
      ["RateLimit", 4_000],
    ] as const) {
      const remaining = response.headers.get(`${scope}-Remaining`);
      const reset = response.headers.get(`${scope}-Reset`);
      if (
        remaining === null ||
        !/^\d+$/.test(remaining) ||
        Number(remaining) > reserve + analyticsPageReserve
      )
        continue;
      const reportedDelay =
        reset !== null && /^\d+$/.test(reset) ? Number(reset) * 1_000 : NaN;
      waitMs = Math.max(
        waitMs,
        Number.isSafeInteger(reportedDelay)
          ? Math.max(1_000, reportedDelay)
          : 300_000,
      );
    }
    if (waitMs > 0)
      this.#graphQLReserveUntil = Math.max(
        this.#graphQLReserveUntil,
        Date.now() + waitMs,
      );
    return response;
  };

  async #analytics(
    query: string,
    variables: Record<string, string>,
    signal?: AbortSignal,
    aliases?: ReadonlySet<string>,
  ) {
    if (Date.now() < this.#graphQLReserveUntil)
      throw new ProviderError("rate-limited");
    const envelope = object(
      await this.#http.readJson({
        purpose: "analytics",
        api: "GraphQL",
        url: new URL(graphQLEndpoint),
        headers: this.#headers,
        fetch: this.#fetchGraphQL,
        signal,
        retry: false,
        body: { query, variables },
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      }),
    );
    const data = object(envelope.data);
    const { errors } = envelope;
    if (errors === undefined) return data;
    if (!aliases && onlyCancelActorErrors(errors)) return data;
    if (!aliases || !Array.isArray(errors) || !errors.length)
      throw new ProviderError("invalid-response");
    // Discard only the affected command. A request error or an unrecognised
    // path cannot safely be isolated to one of the requested jobs.
    for (const error of errors) {
      const path = optionalObject(error)?.path;
      if (!Array.isArray(path) || !aliases.has(path[0]))
        throw new ProviderError("invalid-response");
      if (!path.includes("canceledBy")) delete data[path[0]];
    }
    return data;
  }

  /** A supervised acquisition creates a short-lived agent. Verify the actual
   * command's queue and unique Bunny app tag before attributing its outcome. */
  async getSharedJobs(
    claims: readonly BuildkiteSharedJob[],
    signal?: AbortSignal,
  ) {
    if (
      !claims.length ||
      claims.length > sharedJobsPerRead ||
      claims.some((c) => !uuidPattern.test(c.jobId))
    )
      throw new ProviderError("invalid-request");
    const eligible = claims.flatMap(({ organization, jobId }, i) =>
      organization === this.#organization ? [{ i, jobId }] : [],
    );
    if (!eligible.length) return claims.map(() => null);
    const variables = Object.fromEntries(
      eligible.map(({ i, jobId }) => [
        "s" + i,
        this.#organization + "/" + jobId,
      ]),
    );
    const args = eligible.map(({ i }) => "$s" + i + ": ID!").join(", ");
    const selections = eligible
      .map(
        ({ i }) => `j${i}: job(slug: $s${i}) {
        ... on JobTypeCommand { agent { uuid metaData clusterQueue { uuid } } ${analyticsJobFields} }
      }`,
      )
      .join("\n");
    const data = await this.#analytics(
      `query SharedAnalyticsJobs(${args}) { ${selections} }`,
      variables,
      signal,
      new Set(eligible.map(({ i }) => "j" + i)),
    );
    return claims.map((claim, i) => {
      const job = optionalObject(data["j" + i]);
      const agent = optionalObject(job?.agent);
      const tags = agent?.metaData;
      if (
        claim.organization !== this.#organization ||
        job?.uuid !== claim.jobId ||
        !terminalCommand(job) ||
        typeof agent?.uuid !== "string" ||
        !uuidPattern.test(agent.uuid) ||
        optionalObject(agent.clusterQueue)?.uuid !== claim.queueId ||
        !Array.isArray(tags) ||
        !tags.every((tag) => typeof tag === "string") ||
        runnerTag(tags, "bunny-app-id") !== claim.appId
      )
        return null;
      // A pool can move while its original runner finishes in another region.
      const region = runnerTag(tags, "bunny-region");
      if (!region || !/^[A-Za-z0-9-]{1,32}$/.test(region)) return null;
      try {
        const fact = commandFact(job);
        return fact && { ...fact, region };
      } catch (error) {
        if (error instanceof ProviderError && error.kind === "invalid-response")
          return null;
        throw error;
      }
    });
  }

  /** Read a bounded page of command jobs assigned to this verified Buildkite registration. */
  async getAgentJobs(
    registration: Pick<BuildkiteRegistration, "id" | "graphqlId">,
    signal?: AbortSignal,
  ): Promise<BuildkiteAgentJobs> {
    if (!uuidPattern.test(registration.id) || !registration.graphqlId)
      throw new ProviderError("invalid-request");
    const data = await this.#analytics(
      agentJobsQuery,
      { slug: `${this.#organization}/${registration.id}` },
      signal,
    );
    const agent = object(data.agent);
    if (agent.id !== registration.graphqlId || agent.uuid !== registration.id)
      throw new ProviderError("invalid-response");
    const connection = object(agent.jobs);
    const { edges } = connection;
    const { hasNextPage } = object(connection.pageInfo);
    if (
      !Array.isArray(edges) ||
      edges.length > 25 ||
      typeof hasNextPage !== "boolean"
    )
      throw new ProviderError("invalid-response");
    const jobs: BuildkiteJobFact[] = [];
    let complete = !hasNextPage;
    for (const edge of edges) {
      const node = object(object(edge).node);
      if (!terminalCommand(node)) continue;
      if (node.agent == null || object(node.agent).uuid !== registration.id) {
        complete = false;
        continue;
      }
      const job = commandFact(node);
      if (job) jobs.push(job);
      else complete = false;
    }
    return { connectedAt: timestampMs(agent.connectedAt), jobs, complete };
  }

  async getAgentStatus(
    registration: BuildkiteRegistration,
    signal?: AbortSignal,
  ): Promise<BuildkiteAgentStatus> {
    if (!uuidPattern.test(registration.id) || !registration.graphqlId) {
      throw new ProviderError("invalid-request");
    }
    const body = {
      query: agentStatusQuery,
      variables: { slug: `${this.#organization}/${registration.id}` },
    };
    const envelope = object(
      await this.#http.readJson({
        purpose: "fleet",
        api: "GraphQL",
        url: new URL(graphQLEndpoint),
        headers: this.#headers,
        fetch: this.#fetchGraphQL,
        body,
        signal,
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      }),
    );
    if (envelope.errors !== undefined) {
      // Partial data with errors can't establish an idle or paused registration.
      throw new ProviderError("invalid-response");
    }
    return this.#parseStatus(object(envelope.data).agent, registration);
  }

  /** One GraphQL request per control-loop batch. Keep critical drain reads independent. */
  async getAgentStatuses(
    registrations: BuildkiteRegistration[],
    signal?: AbortSignal,
  ): Promise<(BuildkiteAgentStatus | null)[]> {
    if (
      !registrations.length ||
      registrations.length > 8 ||
      registrations.some((r) => !uuidPattern.test(r.id) || !r.graphqlId)
    )
      throw new ProviderError("invalid-request");
    const variables = Object.fromEntries(
      registrations.map((r, i) => ["s" + i, this.#organization + "/" + r.id]),
    );
    const args = registrations.map((_, i) => "$s" + i + ": ID!").join(", ");
    const selections = registrations
      .map((_, i) => `a${i}: agent(slug: $s${i}) ${statusFields}`)
      .join("\n");
    const envelope = object(
      await this.#http.readJson({
        purpose: "fleet",
        api: "GraphQL",
        url: new URL(graphQLEndpoint),
        headers: this.#headers,
        fetch: this.#fetchGraphQL,
        signal,
        body: {
          query: `query AgentStatuses(${args}) { ${selections} }`,
          variables,
        },
        getRateLimitDelayMs: buildkiteRateLimitDelayMs,
      }),
    );
    if (envelope.errors !== undefined)
      throw new ProviderError("invalid-response");
    const data = object(envelope.data);
    return registrations.map((r, i) => {
      try {
        return this.#parseStatus(data["a" + i], r);
      } catch {
        return null;
      }
    });
  }

  #parseStatus(
    value: unknown,
    registration: BuildkiteRegistration,
  ): BuildkiteAgentStatus {
    const agent = object(value);
    if (agent.id !== registration.graphqlId || agent.uuid !== registration.id) {
      throw new ProviderError("invalid-response");
    }
    const {
      paused,
      pausedNote,
      pausedTimeoutInMinutes,
      connectionState: rawState,
    } = agent;
    const state = connectionState(
      typeof rawState === "string" ? rawState.toLowerCase() : rawState,
    );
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

/** Buildkite's documented maximum pause timeout: 7 days (10,080 minutes). */
export const MAX_PAUSE_TIMEOUT_MINUTES = 10_080;

export interface PauseRequest {
  /** Identifies the owning operation so a later read can attribute the pause. */
  note: string;
  /**
   * Buildkite accepts 1 to 10,080 minutes (7 days).
   * Omitting `timeoutInMinutes` retains the agent's existing pause timeout (which defaults to 5 minutes);
   * an already-paused agent rejects another pause with HTTP 422, so this is a finite hold.
   */
  timeoutInMinutes?: number;
}

function inspectAgentTokenError(body: unknown) {
  if (typeof body !== "object" || body === null || !("message" in body))
    return {};
  // Buildkite's validation message can echo credential values. Retain only
  // the known prefix and the name of a request field at the start of its reason.
  const message = body.message;
  if (typeof message !== "string" || !/^Validation failed\b/i.test(message))
    return {};
  const field = message.match(
    /^Validation failed:\s*(expires[ _]at|allow[ _]all[ _]queues|allowed[ _]queue[ _]ids|description)\b/i,
  )?.[1];
  return {
    message: "Validation failed",
    ...(field ? { fields: [field.toLowerCase().replaceAll(" ", "_")] } : {}),
  };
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
  readonly #http: ReturnType<typeof providerHttp>;
  readonly #headers: Headers;

  constructor({
    organization,
    token,
    meter,
    fetch = globalThis.fetch,
  }: BuildkiteReadOptions) {
    if (
      typeof organization !== "string" ||
      !/^[a-z0-9][a-z0-9_-]*$/i.test(organization) ||
      typeof token !== "string" ||
      !/^[\x21-\x7e]+$/.test(token)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#organization = organization;
    this.#agentsUrl = new URL(
      `/v2/organizations/${organization}/agents`,
      restOrigin,
    );
    this.#fetch = fetch;
    this.#http = providerHttp(meter);
    this.#headers = new Headers({ Authorization: `Bearer ${token}` });
  }

  /** Create a token for exactly one queue. Its value is only returned by this request. */
  async createQueueAgentToken(
    clusterId: string,
    queueId: string,
    description: string,
    signal: AbortSignal,
    expiresAt?: string,
    purpose: "setup" | "jobs" = "setup",
  ): Promise<string> {
    if (
      !uuidPattern.test(clusterId) ||
      !uuidPattern.test(queueId) ||
      !/^[ -~]{1,100}$/.test(description)
    )
      throw invalidWrite();
    const { status, data } = await this.#http.write({
      url: new URL(
        `/v2/organizations/${this.#organization}/clusters/${clusterId}/tokens`,
        restOrigin,
      ),
      method: "POST",
      purpose,
      fetch: this.#fetch,
      headers: this.#headers,
      signal,
      ...(purpose === "jobs" ? { inspectError: inspectAgentTokenError } : {}),
      body: {
        description,
        allow_all_queues: false,
        allowed_queue_ids: [queueId],
        ...(expiresAt ? { expires_at: expiresAt } : {}),
      },
    });
    const result =
      data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const ids = result.allowed_queue_ids;
    if (
      (expiresAt &&
        Date.parse(String(result.expires_at)) !== Date.parse(expiresAt)) ||
      status !== 201 ||
      result.allow_all_queues !== false ||
      !Array.isArray(ids) ||
      ids.length !== 1 ||
      typeof ids[0] !== "string" ||
      ids[0].toLowerCase() !== queueId.toLowerCase() ||
      typeof result.token !== "string" ||
      !/^[\x21-\x7e]{1,512}$/.test(result.token)
    ) {
      throw new ProviderWriteError("invalid-response", status, {
        uncertain: true,
      });
    }
    return result.token;
  }

  async #send(
    agentId: string,
    action: "pause" | "resume",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<void> {
    if (typeof agentId !== "string" || !uuidPattern.test(agentId))
      throw invalidWrite();
    await this.#http.write({
      url: new URL(`${this.#agentsUrl.href}/${agentId}/${action}`),
      method: "PUT",
      purpose: "scaling",
      fetch: this.#fetch,
      headers: this.#headers,
      body,
      signal,
      classify: (status) => (status === 422 ? "conflict" : undefined),
    });
  }

  async pauseAgent(
    agentId: string,
    { note, timeoutInMinutes }: PauseRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if (
      typeof note !== "string" ||
      !note.trim() ||
      note.length > 255 ||
      /[\x00-\x1f\x7f]/.test(note) ||
      (timeoutInMinutes !== undefined &&
        (!Number.isSafeInteger(timeoutInMinutes) ||
          timeoutInMinutes < 1 ||
          timeoutInMinutes > MAX_PAUSE_TIMEOUT_MINUTES))
    ) {
      throw invalidWrite();
    }
    const body =
      timeoutInMinutes === undefined
        ? { note }
        : { note, timeout_in_minutes: timeoutInMinutes };
    await this.#send(agentId, "pause", body, signal);
  }

  async resumeAgent(agentId: string, signal?: AbortSignal): Promise<void> {
    await this.#send(agentId, "resume", undefined, signal);
  }

  #validateJobRef(ref: BuildkiteJobRef): void {
    if (
      typeof ref.pipelineSlug !== "string" ||
      !pipelineSlugPattern.test(ref.pipelineSlug) ||
      typeof ref.buildNumber !== "number" ||
      !Number.isSafeInteger(ref.buildNumber) ||
      ref.buildNumber < 1 ||
      typeof ref.jobId !== "string" ||
      !uuidPattern.test(ref.jobId)
    ) {
      throw invalidWrite();
    }
  }

  #jobUrl(ref: BuildkiteJobRef, suffix: string): URL {
    return new URL(
      `/v2/organizations/${this.#organization}/pipelines/${ref.pipelineSlug}/builds/${ref.buildNumber}/jobs/${ref.jobId}/${suffix}`,
      restOrigin,
    );
  }

  /** Cancel a running or waiting job. Uses REST cancel with GraphQL fallback when available. */
  async cancelJob(ref: BuildkiteJobRef, signal?: AbortSignal): Promise<void> {
    this.#validateJobRef(ref);
    try {
      await this.#http.write({
        url: this.#jobUrl(ref, "cancel"),
        method: "PUT",
        purpose: "jobs",
        fetch: this.#fetch,
        headers: this.#headers,
        signal,
        classify: (status) => (status === 422 ? "conflict" : undefined),
      });
    } catch (error) {
      if (
        error instanceof ProviderWriteError &&
        (error.status === 404 || error.status === 405) &&
        typeof ref.graphqlId === "string" &&
        ref.graphqlId.trim().length > 0
      ) {
        const { status, data } = await this.#http.write({
          url: new URL(graphQLEndpoint),
          method: "POST",
          purpose: "jobs",
          api: "GraphQL",
          fetch: this.#fetch,
          headers: this.#headers,
          signal,
          body: {
            query: `mutation CancelCommandJob($id: ID!) {
              jobTypeCommandCancel(input: { id: $id }) {
                jobTypeCommand { uuid state }
              }
            }`,
            variables: { id: ref.graphqlId },
          },
        });
        const envelope =
          data && typeof data === "object" && !Array.isArray(data)
            ? (data as Record<string, unknown>)
            : null;
        if (status !== 200 || !envelope || envelope.errors !== undefined) {
          throw new ProviderWriteError("invalid-response", status, {
            uncertain: true,
          });
        }
        return;
      }
      throw error;
    }
  }

  /** Retry a failed or canceled job at normal or high priority, returning the new job ID & link. */
  async retryJob(
    request: BuildkiteRetryRequest,
    signal?: AbortSignal,
  ): Promise<BuildkiteRetryResult> {
    this.#validateJobRef(request);
    const highPriority = Boolean(request.highPriority);
    const priority =
      request.priority ?? (highPriority ? defaultHighPriority : 0);
    if (
      !Number.isSafeInteger(priority) ||
      priority < minJobPriority ||
      priority > maxJobPriority
    ) {
      throw invalidWrite();
    }
    const { status, data } = await this.#http.write({
      url: this.#jobUrl(request, "retry"),
      method: "PUT",
      purpose: "jobs",
      fetch: this.#fetch,
      headers: this.#headers,
      signal,
      body:
        request.priority !== undefined || highPriority
          ? { priority }
          : undefined,
      classify: (httpStatus) => (httpStatus === 422 ? "conflict" : undefined),
    });
    const result =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : null;
    const newJobId =
      result && typeof result.id === "string" && uuidPattern.test(result.id)
        ? result.id
        : null;
    if (!newJobId) {
      throw new ProviderWriteError("invalid-response", status, {
        uncertain: true,
      });
    }
    return {
      jobId: newJobId,
      originalJobId: request.jobId,
      buildNumber: request.buildNumber,
      pipelineSlug: request.pipelineSlug,
      webUrl: safeBuildkiteUrl(result?.web_url),
      priority,
      highPriority,
    };
  }

  /**
   * Update the priority of a waiting job in place when supported.
   * When Buildkite rejects in-place reprioritization (HTTP 404/405/422/501), returns
   * `unsupported-in-place` unless `allowFallback: true`, in which case it cancels
   * and requeues the job at the requested priority.
   */
  async reprioritizeJob(
    request: BuildkiteReprioritizeRequest,
    signal?: AbortSignal,
  ): Promise<BuildkiteReprioritizeResult> {
    this.#validateJobRef(request);
    if (
      !Number.isSafeInteger(request.priority) ||
      request.priority < minJobPriority ||
      request.priority > maxJobPriority
    ) {
      throw invalidWrite();
    }
    try {
      await this.#http.write({
        url: this.#jobUrl(request, "priority"),
        method: "PUT",
        purpose: "jobs",
        fetch: this.#fetch,
        headers: this.#headers,
        signal,
        body: { priority: request.priority },
        classify: (status) =>
          status === 404 || status === 405 || status === 422 || status === 501
            ? "conflict"
            : undefined,
      });
      return {
        status: "reprioritized",
        priority: request.priority,
        fallbackUsed: false,
      };
    } catch (error) {
      if (
        error instanceof ProviderWriteError &&
        (error.status === 404 ||
          error.status === 405 ||
          error.status === 422 ||
          error.status === 501)
      ) {
        if (!request.allowFallback) {
          return {
            status: "unsupported-in-place",
            priority: request.priority,
            fallbackUsed: false,
            reason:
              "Buildkite does not support changing priority of an already-queued job in place.",
          };
        }
        await this.cancelJob(request, signal);
        try {
          const requeued = await this.retryJob(
            {
              pipelineSlug: request.pipelineSlug,
              buildNumber: request.buildNumber,
              jobId: request.jobId,
              priority: request.priority,
              highPriority: request.priority > 0,
            },
            signal,
          );
          return {
            status: "reprioritized",
            priority: request.priority,
            fallbackUsed: true,
            newJobId: requeued.jobId,
            newJobUrl: requeued.webUrl,
          };
        } catch (requeueError) {
          return {
            status: "requeue-failed",
            priority: request.priority,
            fallbackUsed: true,
            canceled: true,
            reason:
              requeueError instanceof ProviderWriteError
                ? requeueError.kind
                : "requeue-failed",
          };
        }
      }
      throw error;
    }
  }

  /** Retry all specified failed/canceled jobs in a build at normal or high priority. */
  async retryFailedJobsInBuild(
    request: {
      pipelineSlug: string;
      buildNumber: number;
      jobIds: readonly string[];
      priority?: number;
      highPriority?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BuildkiteRetryBuildResult> {
    if (
      typeof request.pipelineSlug !== "string" ||
      !pipelineSlugPattern.test(request.pipelineSlug) ||
      typeof request.buildNumber !== "number" ||
      !Number.isSafeInteger(request.buildNumber) ||
      request.buildNumber < 1 ||
      !Array.isArray(request.jobIds) ||
      request.jobIds.length === 0 ||
      request.jobIds.length > 50 ||
      request.jobIds.some(
        (id) => typeof id !== "string" || !uuidPattern.test(id),
      )
    ) {
      throw invalidWrite();
    }
    const uniqueIds = [...new Set(request.jobIds)];
    const highPriority = Boolean(request.highPriority);
    const retried: BuildkiteRetryResult[] = [];
    const failed: Array<{ jobId: string; error: string }> = [];
    for (const jobId of uniqueIds) {
      try {
        retried.push(
          await this.retryJob(
            {
              pipelineSlug: request.pipelineSlug,
              buildNumber: request.buildNumber,
              jobId,
              ...(request.priority !== undefined
                ? { priority: request.priority }
                : {}),
              highPriority,
            },
            signal,
          ),
        );
      } catch (error) {
        failed.push({
          jobId,
          error:
            error instanceof ProviderWriteError ? error.kind : "retry-failed",
        });
      }
    }
    return {
      pipelineSlug: request.pipelineSlug,
      buildNumber: request.buildNumber,
      highPriority,
      retried,
      failed,
    };
  }
}

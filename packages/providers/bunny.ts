import { invalidWrite, ProviderError, ProviderWriteError, readProviderJson, sendProviderWrite, type ProviderFetch } from "./http.ts";

const apiRoot = "https://api.bunny.net/mc/";
const appsUrl = new URL("apps", apiRoot);
const pageSize = 100;
const maxListPages = 100;
const maxLogEntries = 1_000;
const maxLogOffset = 2_147_483_647;
const appIdPattern = /^[a-z0-9_-]+$/i;
const accessKeyPattern = /^[\x21-\x7e]+$/;
const regionIdPattern = /^[A-Za-z0-9-]{1,32}$/;
const writeRegistryIdPattern = /^[\x21-\x7e]{1,128}$/;
const responseAppIdPattern = /^[a-z0-9_-]{1,128}$/i;
const appsForbiddenErrorCode = {
  status: 403,
  read(body: unknown): string | undefined {
    return body && typeof body === "object" && "errorKey" in body &&
      body.errorKey === "scopedApiKey.forbidden" ? body.errorKey : undefined;
  },
};
const classifyCreateAppStatus = (status: number) =>
  status === 409 ? "quota" as const : status === 422 ? "invalid-request" as const : undefined;

interface BunnyClientOptions {
  accessKey: string;
  fetch?: ProviderFetch;
  writeTimeoutMs?: number;
}

interface DateRange {
  from: Date;
  to: Date;
}

export interface BunnyChartsQuery extends DateRange {
  granularity: "Minute" | "Hourly" | "Daily";
}

export interface BunnyLogsQuery extends DateRange {
  pod?: string;
  container?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProviderError("invalid-response");
  }
  return value as Record<string, unknown>;
}

function items(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new ProviderError("invalid-response");
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ProviderError("invalid-response");
  }
  return value;
}

function optionalText(value: unknown): string | null {
  return value == null || value === "" ? null : text(value);
}

function quantity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ProviderError("invalid-response");
  }
  return value;
}

function optionalQuantity(value: unknown): number | null {
  return value == null ? null : quantity(value);
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProviderError("invalid-response");
  }
  return value;
}

function optionalCount(value: unknown): number | null {
  return value == null ? null : count(value);
}

function timestamp(value: unknown): string {
  const raw = text(value);
  if (!Number.isFinite(Date.parse(raw))) throw new ProviderError("invalid-response");
  return raw;
}

function appPath(appId: string): string {
  if (!appIdPattern.test(appId)) throw new ProviderError("invalid-request");
  return `apps/${appId}`;
}

function rangeParams(range: DateRange, fromKey: string, toKey: string): URLSearchParams {
  const from = range.from.getTime();
  const to = range.to.getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new ProviderError("invalid-request");
  }
  return new URLSearchParams({ [fromKey]: range.from.toISOString(), [toKey]: range.to.toISOString() });
}

function parseAppItem(value: unknown) {
  const app = record(value);
  return {
    id: text(app.id),
    name: text(app.name),
    status: text(app.status),
  };
}

function parseAppContainer(item: unknown) {
  const container = record(item);
  return {
    id: text(container.id),
    name: text(container.name),
    image: text(container.image),
    imageDigest: optionalText(container.imageDigest),
  };
}

function parseApp(value: unknown) {
  const app = record(value);
  return {
    id: text(app.id),
    name: text(app.name),
    status: text(app.status),
    containers: items(app.containerTemplates).map(parseAppContainer),
  };
}

function parseOverviewContainer(value: unknown) {
  const container = record(value);
  const exitCode = container.exitCode;
  if (exitCode != null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))) {
    throw new ProviderError("invalid-response");
  }
  return {
    id: text(container.id),
    name: text(container.name),
    status: text(container.status),
    restarts: optionalCount(container.numberOfRestarts),
    exitCode: exitCode ?? null,
  };
}

function parsePod(value: unknown) {
  const pod = record(value);
  return {
    name: text(pod.name),
    status: text(pod.status),
    lastHeartbeat: pod.lastHeartBeat == null ? null : timestamp(pod.lastHeartBeat),
    cpuCores: optionalQuantity(pod.cpuUsageCores),
    ramBytes: optionalQuantity(pod.ramUsageBytes),
    ephemeralStorageBytes: optionalCount(pod.ephemeralStorageUsageBytes),
    ephemeralStorageLimitBytes: optionalCount(pod.ephemeralStorageLimitBytes),
    outboundBytesPerSecond: optionalQuantity(pod.outboundBandwidthBytesPerSecond),
    containers: items(pod.containers).map(parseOverviewContainer),
  };
}

function parseOverviewRegion(item: unknown) {
  const region = record(item);
  return { region: text(region.region), pods: items(region.pods).map(parsePod) };
}

function parseOverview(value: unknown) {
  const overview = record(value);
  const limits = overview.limits == null ? null : record(overview.limits);
  return {
    status: text(overview.status),
    activeInstances: count(record(overview.activeInstances).indicator),
    desiredInstances: count(overview.desiredInstances),
    limits: {
      cpuCores: limits === null ? null : optionalQuantity(limits.cpuCores),
      ramBytes: limits === null ? null : optionalQuantity(limits.ramBytes),
      outboundBytesPerSecond: limits === null ? null : optionalQuantity(limits.outboundBandwidthBytesPerSecond),
    },
    regions: items(overview.regions).map(parseOverviewRegion),
  };
}

function buckets(value: unknown) {
  const chart = record(value);
  const result: Array<{ at: string; value: number | null }> = [];
  for (const at in chart) {
    if (!Object.hasOwn(chart, at)) continue;
    result.push({ at: timestamp(at), value: optionalQuantity(chart[at]) });
  }
  return result;
}

function podSeries(value: unknown) {
  if (value == null) return [];
  const map = record(value);
  const result: Array<{ pod: string; region: string; buckets: ReturnType<typeof buckets> }> = [];
  for (const pod in map) {
    if (!Object.hasOwn(map, pod)) continue;
    const series = record(map[pod]);
    result.push({ pod, region: text(series.region), buckets: buckets(series.chart) });
  }
  return result;
}

function volumeSeries(value: unknown) {
  if (value == null) return [];
  const map = record(value);
  const result: Array<{ volume: string; region: string; buckets: ReturnType<typeof buckets> }> = [];
  for (const volume in map) {
    if (!Object.hasOwn(map, volume)) continue;
    const series = record(map[volume]);
    result.push({ volume, region: text(series.region), buckets: buckets(series.chart) });
  }
  return result;
}

function parseReleaseImage(item: unknown) {
  const image = record(item);
  return {
    container: text(image.container),
    image: text(image.image),
    tag: optionalText(image.tag),
    digest: optionalText(image.digest),
  };
}

function parseRelease(value: unknown) {
  const release = record(value);
  if (typeof release.rolledBack !== "boolean") throw new ProviderError("invalid-response");
  return {
    at: timestamp(release.time),
    region: text(release.region),
    rolledBack: release.rolledBack,
    images: items(release.images).map(parseReleaseImage),
  };
}

function parseCharts(value: unknown) {
  const charts = record(value);
  return {
    instances: charts.instancesChart == null ? [] : buckets(charts.instancesChart),
    cpuPercent: podSeries(charts.cpuUsageSplitChart),
    ramBytes: podSeries(charts.ramUsageSplitChart),
    trafficBytes: podSeries(charts.trafficSplitChart),
    ephemeralStorageBytes: podSeries(charts.ephemeralStorageSplitUsageChart),
    ephemeralStorageLimitBytes: podSeries(charts.ephemeralStorageSplitLimitChart),
    volumeCapacity: volumeSeries(charts.volumesSplitCapacityChart),
    releases: charts.releases == null ? [] : items(charts.releases).map(parseRelease),
  };
}

function parseLog(value: unknown) {
  const log = record(value);
  if (!("message" in log)) throw new ProviderError("invalid-response");
  const labels = log.labels == null ? null : record(log.labels);
  return {
    id: text(log.logId),
    timestamp: timestamp(log.timestamp),
    pod: labels === null ? null : optionalText(labels.pod),
    container: labels === null ? null : optionalText(labels.container),
    message: typeof log.message === "string" ? log.message : JSON.stringify(log.message),
  };
}

export interface BunnyRegistryChoice {
  id: string;
  name: string;
}

export interface BunnyRegionChoice {
  id: string;
  name: string;
  hasCapacity: boolean;
}

export interface BunnyImageRepository {
  namespace: string;
  name: string;
}

export interface BunnyImageReference extends BunnyImageRepository {
  tag: string;
}

export class BunnyClient {
  readonly #headers: Readonly<{ AccessKey: string }>;
  readonly #fetch: ProviderFetch;

  constructor(options: BunnyClientOptions) {
    if (typeof options.accessKey !== "string" || !accessKeyPattern.test(options.accessKey)) {
      throw new ProviderError("invalid-request");
    }
    this.#headers = Object.freeze({ AccessKey: options.accessKey });
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async #read(path: string, query?: URLSearchParams, signal?: AbortSignal) {
    const url = new URL(path, apiRoot);
    if (query) url.search = query.toString();
    return readProviderJson({
      url,
      fetch: this.#fetch,
      signal,
      headers: this.#headers,
      errorCode: path === "apps" ? appsForbiddenErrorCode : undefined,
    });
  }

  async getPodLimits(signal?: AbortSignal): Promise<{ cpuMillis: number | null; memoryBytes: number | null }> {
    const limits = record(await this.#read("limits", undefined, signal));
    return {
      cpuMillis: optionalCount(limits.maxCpuMilliCoresPerPod),
      memoryBytes: optionalCount(limits.maxMemoryBytesPerPod),
    };
  }

  async listRegistries(signal?: AbortSignal): Promise<BunnyRegistryChoice[]> {
    const result = record(await this.#read("registries", undefined, signal));
    // Registry objects also contain account identifiers and credential hints.
    return items(result.items).map((entry) => {
      const registry = record(entry);
      return { id: String(count(registry.id)), name: text(registry.displayName) };
    });
  }

  async listRegions(signal?: AbortSignal): Promise<BunnyRegionChoice[]> {
    return this.#listPages("regions", (value) => {
      const region = record(value);
      const id = text(region.id);
      if (!regionIdPattern.test(id) || typeof region.hasCapacity !== "boolean") {
        throw new ProviderError("invalid-response");
      }
      return { id, name: text(region.name), hasCapacity: region.hasCapacity };
    }, signal);
  }

  async #readRegistry(path: string, body: object, signal?: AbortSignal) {
    return readProviderJson({
      url: new URL(`registries/${path}`, apiRoot), fetch: this.#fetch, signal,
      headers: this.#headers, body,
    });
  }

  async listImageRepositories(registryId: string, prefix: string, signal?: AbortSignal): Promise<BunnyImageRepository[]> {
    if (!registryIdPattern.test(registryId) || prefix.length > 100 || (prefix && !imagePrefixPattern.test(prefix))) {
      throw new ProviderError("invalid-request");
    }
    const isPublic = registryId === "dockerhub" || registryId === "github";
    if (isPublic && !prefix) throw new ProviderError("invalid-request");
    const response = isPublic
      ? await this.#readRegistry("public-images/search", { registryId, prefix, size: 25 }, signal)
      : await this.#readRegistry("images", { registryId }, signal);
    const matches = new Map<string, BunnyImageRepository>();
    for (const value of items(response)) {
      const entry = record(value);
      if (!validImagePart(entry.namespace) || !validImagePart(entry.id)) continue;
      const namespace = entry.namespace;
      const name = entry.id.startsWith(namespace + "/") ? entry.id.slice(namespace.length + 1) : entry.id;
      if (!validImagePart(name)) continue;
      const repository = `${namespace}/${name}`;
      if (!repository.startsWith(prefix) && !name.startsWith(prefix)) continue;
      matches.set(repository, { namespace, name });
      if (matches.size === 25) break;
    }
    return [...matches.values()];
  }

  async listImageTags(registryId: string, image: BunnyImageRepository, signal?: AbortSignal): Promise<string[]> {
    if (!registryIdPattern.test(registryId) || !validImagePart(image.namespace) || !validImagePart(image.name)) {
      throw new ProviderError("invalid-request");
    }
    const response = record(await this.#readRegistry("tags/paged", {
      registryId, imageNamespace: image.namespace, imageName: image.name, limit: 100,
    }, signal));
    const raw = items(response.items);
    const limit = Math.min(raw.length, 100);
    const tags = new Set<string>();
    for (let i = 0; i < limit; i++) {
      const name = record(raw[i]).name;
      if (validImageTag(name)) tags.add(name);
    }
    return [...tags];
  }

  async resolveImageDigest(registryId: string, image: BunnyImageReference, signal?: AbortSignal): Promise<string> {
    if (!registryIdPattern.test(registryId) || !validImagePart(image.namespace) || !validImagePart(image.name) ||
        !validImageTag(image.tag)) throw new ProviderError("invalid-request");
    // Bunny's configuration suggestions pin the manifest for its supported platform, Linux AMD64.
    const result = record(await this.#readRegistry("config-suggestions", {
      registryId, imageNamespace: image.namespace, imageName: image.name, tag: image.tag,
    }, signal));
    if (typeof result.digest !== "string" || !digestPattern.test(result.digest)) throw new ProviderError("invalid-response");
    return result.digest;
  }

  async listApps(signal?: AbortSignal) {
    return this.#listPages("apps", parseAppItem, signal);
  }

  async #listPages<T extends { id: string }>(path: string, parse: (entry: unknown) => T, signal?: AbortSignal): Promise<T[]> {
    const entries: T[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    const query = new URLSearchParams({ limit: String(pageSize) });
    let expectedTotal: number | null = null;
    for (let page = 0; page < maxListPages; page++) {
      const result = record(await this.#read(path, query, signal));
      const pageTotal = result.meta == null ? null : optionalCount(record(result.meta).totalItems);
      expectedTotal ??= pageTotal;
      if (pageTotal !== null && pageTotal !== expectedTotal) throw new ProviderError("invalid-response");
      for (const item of items(result.items)) {
        const parsed = parse(item);
        if (ids.has(parsed.id)) throw new ProviderError("invalid-response");
        ids.add(parsed.id);
        entries.push(parsed);
      }
      const cursor = optionalText(result.cursor);
      if (cursor === null) {
        if (expectedTotal === null ? result.cursor === undefined : entries.length !== expectedTotal) {
          throw new ProviderError("invalid-response");
        }
        return entries;
      }
      if (cursors.has(cursor)) throw new ProviderError("invalid-response");
      cursors.add(cursor);
      query.set("nextCursor", cursor);
    }
    throw new ProviderError("invalid-response");
  }

  async getApp(appId: string) {
    const app = parseApp(await this.#read(appPath(appId)));
    if (app.id !== appId) throw new ProviderError("invalid-response");
    return app;
  }

  async getOverview(appId: string) {
    return parseOverview(await this.#read(`${appPath(appId)}/overview`));
  }

  async getCharts(appId: string, options: BunnyChartsQuery) {
    const query = rangeParams(options, "fromDate", "toDate");
    if (options.granularity !== "Minute" && options.granularity !== "Hourly" && options.granularity !== "Daily") {
      throw new ProviderError("invalid-request");
    }
    query.set("granularity", options.granularity);
    return parseCharts(await this.#read(`${appPath(appId)}/statistics/charts`, query));
  }

  async getLogs(appId: string, options: BunnyLogsQuery) {
    const query = rangeParams(options, "from", "to");
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxLogEntries ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > maxLogOffset) {
      throw new ProviderError("invalid-request");
    }
    if (options.pod !== undefined) {
      if (!options.pod.trim() || options.pod.includes(",")) throw new ProviderError("invalid-request");
      query.set("pod", options.pod);
    }
    if (options.container !== undefined) {
      if (!options.container.trim() || options.container.includes(",")) throw new ProviderError("invalid-request");
      query.set("container", options.container);
    }
    if (options.search !== undefined) query.set("search", options.search);
    query.set("limit", String(limit));
    query.set("offset", String(offset));

    const result = record(await this.#read(`${appPath(appId)}/logs`, query));
    const logs = items(result.items);
    const nextOffset = result.meta == null ? null : optionalCount(record(result.meta).nextOffset);
    if (logs.length > limit ||
        (nextOffset !== null && (nextOffset <= offset || nextOffset > maxLogOffset))) {
      throw new ProviderError("invalid-response");
    }
    return { items: logs.map(parseLog), nextOffset };
  }

  async getSummary(appId: string) {
    const summary = record(await this.#read(`${appPath(appId)}/summary`));
    return { monthlyCost: quantity(summary.monthlyCost) };
  }
}

export interface RunnerAppRequest {
  /** The planned runner name, recorded before the request is sent. */
  name: string;
  /** Region code from Bunny's dashboard. */
  region: string;
  /** Registry ID from Bunny's dashboard. The manager's key can't list registries. */
  registryId: string;
  image: { namespace: string; name: string; tag: string; digest: string };
  environment: Readonly<Record<string, string>>;
  terminationGracePeriodSeconds: number;
}

const appNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// Use Bunny's image grammar with lowercase Docker repository names and namespaces.
const registryIdPattern = /^(?:[0-9]{1,20}|dockerhub|github)$/;
const imagePrefixPattern = /^[a-z0-9][a-z0-9./_-]*$/;
const imagePartPattern = /^[a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*$/;
const imageTagPattern = /^[a-zA-Z0-9]+(?:[._-]{1,2}[a-zA-Z0-9]+)*$/;

function validImagePart(value: unknown): value is string {
  return typeof value === "string" && value.length <= 100 && imagePartPattern.test(value);
}

function validImageTag(value: unknown): value is string {
  return typeof value === "string" && value.length <= 100 && imageTagPattern.test(value);
}

const digestPattern = /^sha256:[0-9a-f]{64}$/;
const environmentNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const fieldPattern = /^[A-Za-z0-9_.$[\]-]{1,128}$/;

function validateRunnerApp(request: RunnerAppRequest): void {
  const { image, environment } = request;
  let valid =
    typeof request.name === "string" && appNamePattern.test(request.name) &&
    typeof request.region === "string" && regionIdPattern.test(request.region) &&
    typeof request.registryId === "string" && writeRegistryIdPattern.test(request.registryId) &&
    typeof image.namespace === "string" && imagePartPattern.test(image.namespace) &&
    typeof image.name === "string" && imagePartPattern.test(image.name) &&
    typeof image.tag === "string" && image.tag.length <= 128 && imageTagPattern.test(image.tag) &&
    typeof image.digest === "string" && digestPattern.test(image.digest) &&
    Number.isSafeInteger(request.terminationGracePeriodSeconds) &&
    // Bunny's schema caps the grace period at 300 seconds.
    request.terminationGracePeriodSeconds >= 1 && request.terminationGracePeriodSeconds <= 300;
  if (valid) {
    for (const name in environment) {
      if (!Object.hasOwn(environment, name)) continue;
      const value = environment[name];
      if (!environmentNamePattern.test(name) || typeof value !== "string" || value.includes("\0")) {
        valid = false;
        break;
      }
    }
  }
  if (!valid) throw invalidWrite();
}

function inspectBunnyError(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return {};
  const error = body as Record<string, unknown>;
  // Keep validation field names and an app ID. Messages can echo submitted values.
  const fields: string[] = [];
  if (Array.isArray(error.errors)) {
    for (const item of error.errors) {
      const field = typeof item === "object" && item !== null ? (item as Record<string, unknown>).field : null;
      if (typeof field === "string" && fieldPattern.test(field)) fields.push(field);
    }
  }
  const appId = typeof error.id === "string" && responseAppIdPattern.test(error.id) ? error.id : undefined;
  // An ID still indicates a partial save when its format prevents exposing it.
  return { uncertain: error.id != null, ...(fields.length ? { fields } : {}), ...(appId ? { appId } : {}) };
}

/**
 * Runner creation and deletion. Every call sends exactly one request. After a
 * failure marked uncertain, find the app by name with BunnyClient.listApps, or
 * read it with getApp, before deciding to send again.
 */
export class BunnyWriteClient {
  readonly #headers: Readonly<{ AccessKey: string }>;
  readonly #fetch: ProviderFetch;
  readonly #writeTimeoutMs?: number;

  constructor(options: BunnyClientOptions) {
    if (typeof options.accessKey !== "string" || !accessKeyPattern.test(options.accessKey)) {
      throw new ProviderError("invalid-request");
    }
    this.#headers = Object.freeze({ AccessKey: options.accessKey });
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#writeTimeoutMs = options.writeTimeoutMs;
  }

  /** Create one single-replica runner app with no endpoints or volumes, and deploy it. */
  async createRunnerApp(request: RunnerAppRequest): Promise<{ id: string }> {
    validateRunnerApp(request);
    const { image, environment } = request;
    const environmentVariables: Array<{ name: string; value: string }> = [];
    for (const name in environment) {
      if (!Object.hasOwn(environment, name)) continue;
      environmentVariables.push({ name, value: environment[name]! });
    }
    const { status, data } = await sendProviderWrite({
      url: appsUrl,
      method: "POST",
      fetch: this.#fetch,
      timeoutMs: this.#writeTimeoutMs,
      headers: this.#headers,
      body: {
        name: request.name,
        runtimeType: "shared",
        autoScaling: { min: 1, max: 1 },
        regionSettings: {
          requiredRegionIds: [request.region],
          allowedRegionIds: [request.region],
          maxAllowedRegions: 1,
        },
        terminationGracePeriodSeconds: request.terminationGracePeriodSeconds,
        deploy: true,
        containerTemplates: [{
          name: "runner",
          imageNamespace: image.namespace,
          imageName: image.name,
          imageTag: image.tag,
          imageDigest: image.digest,
          imageRegistryId: request.registryId,
          imagePullPolicy: "ifNotPresent",
          environmentVariables,
          endpoints: [],
          volumeMounts: [],
        }],
        volumes: [],
      },
      // Bunny documents 409 for a reached application count limit.
      classify: classifyCreateAppStatus,
      inspectError: inspectBunnyError,
    });
    const id = typeof data === "object" && data !== null ? (data as Record<string, unknown>).id : undefined;
    if (typeof id !== "string" || !responseAppIdPattern.test(id)) {
      // Bunny accepted the request, so the app may exist without a usable ID.
      throw new ProviderWriteError("invalid-response", status, { uncertain: true });
    }
    return { id };
  }

  /**
   * Request deletion of one app. Bunny accepts it and deletes asynchronously,
   * so read the app until it returns not-found. A not-found here means the app
   * was already gone.
   */
  async deleteApp(appId: string): Promise<void> {
    if (typeof appId !== "string" || !appIdPattern.test(appId)) throw invalidWrite();
    await sendProviderWrite({
      url: new URL(`apps/${appId}`, apiRoot),
      method: "DELETE",
      fetch: this.#fetch,
      timeoutMs: this.#writeTimeoutMs,
      headers: this.#headers,
    });
  }
}

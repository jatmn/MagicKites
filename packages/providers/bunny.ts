import {
  invalidWrite,
  ProviderError,
  providerFailure,
  ProviderWriteError,
  providerHttp,
  type ProviderFailure,
  type ApiMeter,
  type ProviderFetch,
} from "./http.ts";

const apiRoot = "https://api.bunny.net/mc/";
const pageSize = 100;
const maxListPages = 100;
const maxLogEntries = 1_000;
const maxLogOffset = 2_147_483_647;

interface BunnyClientOptions {
  accessKey: string;
  fetch?: ProviderFetch;
  meter?: ApiMeter;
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

function optionalBoolean(value: unknown): boolean | null {
  if (value == null) return null;
  if (typeof value !== "boolean") throw new ProviderError("invalid-response");
  return value;
}

function timestamp(value: unknown): string {
  const raw = text(value);
  if (!Number.isFinite(Date.parse(raw)))
    throw new ProviderError("invalid-response");
  return raw;
}

function appPath(appId: string): string {
  if (!/^[a-z0-9_-]+$/i.test(appId)) throw new ProviderError("invalid-request");
  return `apps/${appId}`;
}

function rangeParams(
  range: DateRange,
  fromKey: string,
  toKey: string,
): URLSearchParams {
  const from = range.from.getTime();
  const to = range.to.getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new ProviderError("invalid-request");
  }
  return new URLSearchParams({
    [fromKey]: range.from.toISOString(),
    [toKey]: range.to.toISOString(),
  });
}

function parseAppItem(value: unknown) {
  const app = record(value);
  return {
    id: text(app.id),
    name: text(app.name),
    status: text(app.status),
  };
}

function parseApp(value: unknown) {
  const app = record(value);
  return {
    ...parseAppItem(app),
    containers: items(app.containerTemplates).map((item) => {
      const container = record(item);
      return {
        id: text(container.id),
        name: text(container.name),
        image: text(container.image),
        imageDigest: optionalText(container.imageDigest),
      };
    }),
  };
}

function parseOverviewContainer(value: unknown) {
  const container = record(value);
  const exitCode = container.exitCode;
  if (
    exitCode != null &&
    (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))
  ) {
    throw new ProviderError("invalid-response");
  }
  const ready = optionalBoolean(container.ready ?? container.isReady);
  const healthStatus = optionalText(
    container.healthStatus ?? container.readinessStatus,
  );
  return {
    id: text(container.id),
    name: text(container.name),
    status: text(container.status),
    restarts: optionalCount(container.numberOfRestarts),
    // Expose only recognized status codes, never free-form provider messages.
    ...(typeof container.reason === "string" &&
    /^(OOMKilled|Error|Completed|CrashLoopBackOff|ContainerCannotRun|Evicted)$/i.test(
      container.reason,
    )
      ? { reason: container.reason }
      : {}),
    exitCode: exitCode ?? null,
    ...(ready === null ? {} : { ready }),
    ...(healthStatus === null ? {} : { healthStatus }),
  };
}

const bunnyReadyContainerStatuses = new Set([
  "running",
  "ready",
  "active",
  "healthy",
]);
const bunnyHealthyReadinessStatuses = new Set([
  "ready",
  "healthy",
  "passing",
  "ok",
]);

/**
 * Determine whether a Bunny overview container is ready.
 * Strictly honors explicit `ready`/`isReady` booleans and `healthStatus`/`readinessStatus`
 * strings when Bunny includes them, and otherwise falls back to container `status`.
 */
export function isBunnyContainerReady(container: {
  status: string;
  ready?: boolean | null;
  healthStatus?: string | null;
}): boolean {
  if (container.ready === false) return false;
  if (
    container.healthStatus != null &&
    !bunnyHealthyReadinessStatuses.has(container.healthStatus.toLowerCase())
  ) {
    return false;
  }
  return bunnyReadyContainerStatuses.has(container.status.toLowerCase());
}

function parsePod(value: unknown) {
  const pod = record(value);
  return {
    name: text(pod.name),
    status: text(pod.status),
    lastHeartbeat:
      pod.lastHeartBeat == null ? null : timestamp(pod.lastHeartBeat),
    cpuCores: optionalQuantity(pod.cpuUsageCores),
    ramBytes: optionalQuantity(pod.ramUsageBytes),
    ephemeralStorageBytes: optionalCount(pod.ephemeralStorageUsageBytes),
    ephemeralStorageLimitBytes: optionalCount(pod.ephemeralStorageLimitBytes),
    outboundBytesPerSecond: optionalQuantity(
      pod.outboundBandwidthBytesPerSecond,
    ),
    containers: items(pod.containers).map(parseOverviewContainer),
  };
}

function parseOverviewRegion(value: unknown) {
  const region = record(value);
  return {
    region: text(region.region),
    ...(region.status == null ? {} : { status: text(region.status) }),
    pods: items(region.pods).map(parsePod),
  };
}

function parseOverview(value: unknown) {
  const overview = record(value);
  const limits = overview.limits == null ? {} : record(overview.limits);
  return {
    status: text(overview.status),
    activeInstances: count(record(overview.activeInstances).indicator),
    desiredInstances: count(overview.desiredInstances),
    limits: {
      cpuCores: optionalQuantity(limits.cpuCores),
      ramBytes: optionalQuantity(limits.ramBytes),
      outboundBytesPerSecond: optionalQuantity(
        limits.outboundBandwidthBytesPerSecond,
      ),
    },
    regions: items(overview.regions).map(parseOverviewRegion),
  };
}

function buckets(value: unknown) {
  return Object.entries(record(value)).map(([at, sample]) => ({
    at: timestamp(at),
    value: optionalQuantity(sample),
  }));
}

function podSeries(value: unknown) {
  if (value == null) return [];
  return Object.entries(record(value)).map(([pod, value]) => {
    const series = record(value);
    return { pod, region: text(series.region), buckets: buckets(series.chart) };
  });
}

function volumeSeries(value: unknown) {
  if (value == null) return [];
  return Object.entries(record(value)).map(([volume, value]) => {
    const series = record(value);
    return {
      volume,
      region: text(series.region),
      buckets: buckets(series.chart),
    };
  });
}

function parseRelease(value: unknown) {
  const release = record(value);
  if (typeof release.rolledBack !== "boolean")
    throw new ProviderError("invalid-response");
  return {
    at: timestamp(release.time),
    region: text(release.region),
    rolledBack: release.rolledBack,
    images: items(release.images).map((item) => {
      const image = record(item);
      return {
        container: text(image.container),
        image: text(image.image),
        tag: optionalText(image.tag),
        digest: optionalText(image.digest),
      };
    }),
  };
}

function parseCharts(value: unknown) {
  const charts = record(value);
  return {
    instances:
      charts.instancesChart == null ? [] : buckets(charts.instancesChart),
    cpuPercent: podSeries(charts.cpuUsageSplitChart),
    ramBytes: podSeries(charts.ramUsageSplitChart),
    trafficBytes: podSeries(charts.trafficSplitChart),
    ephemeralStorageBytes: podSeries(charts.ephemeralStorageSplitUsageChart),
    ephemeralStorageLimitBytes: podSeries(
      charts.ephemeralStorageSplitLimitChart,
    ),
    volumeCapacity: volumeSeries(charts.volumesSplitCapacityChart),
    releases:
      charts.releases == null ? [] : items(charts.releases).map(parseRelease),
  };
}

function parseLog(value: unknown) {
  const log = record(value);
  if (!("message" in log)) throw new ProviderError("invalid-response");
  const labels = log.labels == null ? {} : record(log.labels);
  return {
    id: text(log.logId),
    timestamp: timestamp(log.timestamp),
    pod: optionalText(labels.pod),
    container: optionalText(labels.container),
    message:
      typeof log.message === "string"
        ? log.message
        : JSON.stringify(log.message),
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

export interface BunnyZoneKeys {
  dns?: { accessKey: string; zoneId: string };
  pull?: { accessKey: string; zoneId: string };
}

export class BunnyClient {
  #accessKey: string;
  #fetch: ProviderFetch;
  readonly #http: ReturnType<typeof providerHttp>;

  constructor(options: BunnyClientOptions) {
    if (
      typeof options.accessKey !== "string" ||
      !/^[\x21-\x7e]+$/.test(options.accessKey)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#accessKey = options.accessKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#http = providerHttp(options.meter);
  }

  async #read(
    path: string,
    query: URLSearchParams | undefined,
    signal: AbortSignal | undefined,
    purpose: "analytics" | "fleet" | "setup" | "logs",
  ) {
    const url = new URL(path, apiRoot);
    if (query) url.search = query.toString();
    return this.#http.readJson({
      url,
      purpose,
      fetch: this.#fetch,
      signal,
      headers: { AccessKey: this.#accessKey },
      errorCode: {
        status: 403,
        read: (body: unknown) =>
          body &&
          typeof body === "object" &&
          "errorKey" in body &&
          body.errorKey === "scopedApiKey.forbidden"
            ? body.errorKey
            : undefined,
      },
    });
  }

  /** Probe only the configured keys. Discard zone contents without decoding them. */
  async checkKeyScopes(
    zones: BunnyZoneKeys = {},
    signal?: AbortSignal,
  ): Promise<BunnyPermissionCheck[]> {
    const check = async (
      id: BunnyPermissionCheckId,
      label: string,
      expected: BunnyPermissionName | { deny: BunnyKeyName },
      path: string,
      accessKey: string,
    ): Promise<BunnyPermissionCheck> => {
      const permission =
        typeof expected === "string" ? expected : ("No access" as const);
      const meta = { id, label, permission };
      try {
        await this.#http.readJson({
          purpose: "setup",
          url: new URL(path, apiRoot),
          headers: { AccessKey: accessKey },
          fetch: this.#fetch,
          signal,
          successStatus: 200,
          discardBody: true,
          retry: false,
        });
        return typeof expected === "string"
          ? { ...meta, status: "ok" }
          : { ...meta, status: "over-broad", keyName: expected.deny };
      } catch (error) {
        const failure = providerFailure(error);
        if (failure.status !== 403)
          return { ...meta, status: "unavailable", failure };
        return typeof expected === "string"
          ? { ...meta, status: "missing-permission", failure }
          : { ...meta, status: "ok" };
      }
    };
    const checks = [
      check(
        "listDnsZones",
        "Manager key · DNS zones",
        { deny: "BUNNY_API_KEY" },
        "/dnszone",
        this.#accessKey,
      ),
      check(
        "listPullZones",
        "Manager key · pull zones",
        { deny: "BUNNY_API_KEY" },
        "/pullzone",
        this.#accessKey,
      ),
    ];
    if (zones.dns) {
      checks.push(
        check(
          "getDnsZone",
          "DNS key · selected zone",
          "DnsZone.Read",
          `/dnszone/${encodeURIComponent(zones.dns.zoneId)}`,
          zones.dns.accessKey,
        ),
        check(
          "dnsApps",
          "DNS key · apps",
          { deny: "BUNNY_DNS_API_KEY" },
          "/mc/apps",
          zones.dns.accessKey,
        ),
      );
    }
    if (zones.pull) {
      checks.push(
        check(
          "getPullZone",
          "Pull key · selected zone",
          "PullZone.Read",
          `/pullzone/${encodeURIComponent(zones.pull.zoneId)}`,
          zones.pull.accessKey,
        ),
        check(
          "pullApps",
          "Pull key · apps",
          { deny: "BUNNY_PULLZONE_API_KEY" },
          "/mc/apps",
          zones.pull.accessKey,
        ),
      );
    }
    return Promise.all(checks);
  }

  async getPodLimits(
    signal?: AbortSignal,
  ): Promise<{ cpuMillis: number | null; memoryBytes: number | null }> {
    const limits = record(
      await this.#read("limits", undefined, signal, "setup"),
    );
    return {
      cpuMillis: optionalCount(limits.maxCpuMilliCoresPerPod),
      memoryBytes: optionalCount(limits.maxMemoryBytesPerPod),
    };
  }

  async listRegistries(signal?: AbortSignal): Promise<BunnyRegistryChoice[]> {
    const result = record(
      await this.#read("registries", undefined, signal, "setup"),
    );
    // Registry objects also contain account identifiers and credential hints.
    return items(result.items).map((entry) => {
      const registry = record(entry);
      return {
        id: String(count(registry.id)),
        name: text(registry.displayName),
      };
    });
  }

  async listRegions(signal?: AbortSignal): Promise<BunnyRegionChoice[]> {
    return this.#listPages(
      "regions",
      (value) => {
        const region = record(value);
        const id = text(region.id);
        if (
          !/^[A-Za-z0-9-]{1,32}$/.test(id) ||
          typeof region.hasCapacity !== "boolean"
        ) {
          throw new ProviderError("invalid-response");
        }
        return { id, name: text(region.name), hasCapacity: region.hasCapacity };
      },
      signal,
      "setup",
    );
  }

  async #readRegistry(path: string, body: object, signal?: AbortSignal) {
    return this.#http.readJson({
      purpose: "releases",
      url: new URL(`registries/${path}`, apiRoot),
      fetch: this.#fetch,
      signal,
      headers: { AccessKey: this.#accessKey },
      body,
    });
  }

  async listImageRepositories(
    registryId: string,
    prefix: string,
    signal?: AbortSignal,
  ): Promise<BunnyImageRepository[]> {
    if (
      !registryIdPattern.test(registryId) ||
      prefix.length > 100 ||
      (prefix && !imagePrefixPattern.test(prefix))
    ) {
      throw new ProviderError("invalid-request");
    }
    const isPublic = registryId === "dockerhub" || registryId === "github";
    if (isPublic && !prefix) throw new ProviderError("invalid-request");
    const response = isPublic
      ? await this.#readRegistry(
          "public-images/search",
          { registryId, prefix, size: 25 },
          signal,
        )
      : await this.#readRegistry("images", { registryId }, signal);
    const matches = new Map<string, BunnyImageRepository>();
    for (const value of items(response)) {
      const entry = record(value);
      if (!validImagePart(entry.namespace) || !validImagePart(entry.id))
        continue;
      const namespace = entry.namespace;
      const name = entry.id.startsWith(namespace + "/")
        ? entry.id.slice(namespace.length + 1)
        : entry.id;
      if (!validImagePart(name)) continue;
      const repository = `${namespace}/${name}`;
      if (!repository.startsWith(prefix) && !name.startsWith(prefix)) continue;
      matches.set(repository, { namespace, name });
      if (matches.size === 25) break;
    }
    return [...matches.values()];
  }

  async listImageTags(
    registryId: string,
    image: BunnyImageRepository,
    signal?: AbortSignal,
    onIncomplete?: () => void,
  ): Promise<string[]> {
    if (
      !registryIdPattern.test(registryId) ||
      !validImagePart(image.namespace) ||
      !validImagePart(image.name)
    ) {
      throw new ProviderError("invalid-request");
    }
    // Setup needs only suggestions. Releases asks for a complete list and
    // must distinguish a short page or failed continuation from the newest tag.
    const tags = new Set<string>();
    const seen = new Set<string>();
    let received = 0;
    let total: number | null = null;
    const readPage = async (cursor?: string): Promise<boolean> => {
      try {
        const response = record(
          await this.#readRegistry(
            "tags/paged",
            {
              registryId,
              imageNamespace: image.namespace,
              imageName: image.name,
              limit: 100,
              ...(cursor ? { cursor } : {}),
            },
            signal,
          ),
        );
        const values = items(response.items);
        for (const item of values.slice(0, 100)) {
          const tag = record(item).name;
          if (validImageTag(tag)) tags.add(tag);
        }
        if (!onIncomplete) return true;
        received += values.length;
        if (values.length > 100) return false;
        if (response.meta != null) {
          const advertised = optionalCount(record(response.meta).totalItems);
          if (advertised !== null && total !== null && advertised !== total)
            return false;
          total ??= advertised;
        }
        const next = optionalText(response.cursor);
        if (!next) return total === null || total === received;
        if (seen.has(next) || seen.size >= 3) return false;
        seen.add(next);
        return readPage(next);
      } catch (error) {
        if (!cursor || signal?.aborted) throw error;
        return false;
      }
    };
    if (!(await readPage())) onIncomplete?.();
    return [...tags];
  }

  async resolveImageDigest(
    registryId: string,
    image: BunnyImageReference,
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      !registryIdPattern.test(registryId) ||
      !validImagePart(image.namespace) ||
      !validImagePart(image.name) ||
      !validImageTag(image.tag)
    )
      throw new ProviderError("invalid-request");
    // Bunny's configuration suggestions pin the manifest for its supported platform, Linux AMD64.
    const result = record(
      await this.#readRegistry(
        "config-suggestions",
        {
          registryId,
          imageNamespace: image.namespace,
          imageName: image.name,
          tag: image.tag,
        },
        signal,
      ),
    );
    if (typeof result.digest !== "string" || !digestPattern.test(result.digest))
      throw new ProviderError("invalid-response");
    return result.digest;
  }

  async listApps(signal?: AbortSignal, purpose: "fleet" | "setup" = "fleet") {
    return this.#listPages("apps", parseAppItem, signal, purpose);
  }

  async #listPages<T extends { id: string }>(
    path: string,
    parse: (entry: unknown) => T,
    signal: AbortSignal | undefined,
    purpose: "fleet" | "setup",
  ): Promise<T[]> {
    const entries: T[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    const query = new URLSearchParams({ limit: String(pageSize) });
    let expectedTotal: number | null = null;
    for (let page = 0; page < maxListPages; page++) {
      const result = record(await this.#read(path, query, signal, purpose));
      const pageTotal =
        result.meta == null
          ? null
          : optionalCount(record(result.meta).totalItems);
      expectedTotal ??= pageTotal;
      if (pageTotal !== null && pageTotal !== expectedTotal)
        throw new ProviderError("invalid-response");
      for (const item of items(result.items)) {
        const parsed = parse(item);
        if (ids.has(parsed.id)) throw new ProviderError("invalid-response");
        ids.add(parsed.id);
        entries.push(parsed);
      }
      const cursor = optionalText(result.cursor);
      if (cursor === null) {
        if (
          expectedTotal === null
            ? result.cursor === undefined
            : entries.length !== expectedTotal
        ) {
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

  async getApp(
    appId: string,
    signal?: AbortSignal,
    purpose: "fleet" | "setup" = "fleet",
  ) {
    const app = parseApp(
      await this.#read(appPath(appId), undefined, signal, purpose),
    );
    if (app.id !== appId) throw new ProviderError("invalid-response");
    return app;
  }

  async getOverview(
    appId: string,
    signal?: AbortSignal,
    purpose: "fleet" | "analytics" = "fleet",
  ) {
    return parseOverview(
      await this.#read(
        `${appPath(appId)}/overview`,
        undefined,
        signal,
        purpose,
      ),
    );
  }

  async getCharts(
    appId: string,
    options: BunnyChartsQuery,
    signal?: AbortSignal,
    purpose: "analytics" | "setup" = "analytics",
  ) {
    const query = rangeParams(options, "fromDate", "toDate");
    if (!["Minute", "Hourly", "Daily"].includes(options.granularity)) {
      throw new ProviderError("invalid-request");
    }
    query.set("granularity", options.granularity);
    return parseCharts(
      await this.#read(
        `${appPath(appId)}/statistics/charts`,
        query,
        signal,
        purpose,
      ),
    );
  }

  async getLogs(appId: string, options: BunnyLogsQuery, signal?: AbortSignal) {
    const query = rangeParams(options, "from", "to");
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > maxLogEntries ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > maxLogOffset
    ) {
      throw new ProviderError("invalid-request");
    }
    for (const field of ["pod", "container"] as const) {
      const value = options[field];
      if (value === undefined) continue;
      if (!value.trim() || value.includes(","))
        throw new ProviderError("invalid-request");
      query.set(field, value);
    }
    if (options.search !== undefined) query.set("search", options.search);
    query.set("limit", String(limit));
    query.set("offset", String(offset));

    const result = record(
      await this.#read(`${appPath(appId)}/logs`, query, signal, "logs"),
    );
    const logs = items(result.items);
    const nextOffset =
      result.meta == null
        ? null
        : optionalCount(record(result.meta).nextOffset);
    if (
      logs.length > limit ||
      (nextOffset !== null &&
        (nextOffset <= offset || nextOffset > maxLogOffset))
    ) {
      throw new ProviderError("invalid-response");
    }
    return { items: logs.map(parseLog), nextOffset };
  }

  async getSummary(
    appId: string,
    signal?: AbortSignal,
    purpose: "analytics" | "setup" = "analytics",
  ) {
    const summary = record(
      await this.#read(`${appPath(appId)}/summary`, undefined, signal, purpose),
    );
    return { monthlyCost: quantity(summary.monthlyCost) };
  }
}

export type BunnyPermissionName =
  "Read" | "Statistics" | "DnsZone.Read" | "PullZone.Read";
export type BunnyPermissionCheckId =
  | "listApps"
  | "getApp"
  | "getCharts"
  | "getSummary"
  | "listDnsZones"
  | "listPullZones"
  | "getDnsZone"
  | "dnsApps"
  | "getPullZone"
  | "pullApps";
export type BunnyPermissionCheckStatus =
  "ok" | "missing-permission" | "over-broad" | "unavailable" | "skipped";

type BunnyKeyName =
  "BUNNY_API_KEY" | "BUNNY_DNS_API_KEY" | "BUNNY_PULLZONE_API_KEY";

export interface BunnyPermissionCheck {
  /** Only the name of the setting that unexpectedly allowed a read. */
  readonly keyName?: BunnyKeyName;
  readonly id: BunnyPermissionCheckId;
  readonly label: string;
  readonly permission: BunnyPermissionName | "No access";
  readonly status: BunnyPermissionCheckStatus;
  readonly failure?: ProviderFailure;
  readonly detail?: string;
}

export interface BunnyPermissionsReport {
  readonly checkedAt: number;
  readonly probedAppId: string | null;
  readonly checks: readonly BunnyPermissionCheck[];
  readonly missingPermissions: readonly BunnyPermissionName[];
}

export type BunnyPermissionProbeClient = Pick<
  BunnyClient,
  "listApps" | "getApp" | "getCharts" | "getSummary" | "checkKeyScopes"
>;

export interface ProbeBunnyPermissionsOptions {
  zones?: BunnyZoneKeys;
  /** Preferred app ID to probe when available (for example a managed runner app). */
  preferredAppId?: string | null;
  /** Clock used for checkedAt and the statistics/charts query window. */
  now?: () => number;
  signal?: AbortSignal;
}

const permissionCheckMeta: ReadonlyArray<{
  readonly id: BunnyPermissionCheckId;
  readonly label: string;
  readonly permission: BunnyPermissionName;
}> = [
  { id: "listApps", label: "List apps", permission: "Read" },
  { id: "getApp", label: "Read app", permission: "Read" },
  { id: "getCharts", label: "Metrics charts", permission: "Statistics" },
  { id: "getSummary", label: "Cost summary", permission: "Statistics" },
];

export function isBunnyMissingPermissionFailure(
  failure: ProviderFailure,
): boolean {
  return (
    failure.kind === "forbidden" ||
    failure.status === 403 ||
    failure.providerCode === "scopedApiKey.forbidden"
  );
}

export function missingBunnyPermissions(
  checks: readonly BunnyPermissionCheck[],
): BunnyPermissionName[] {
  const missing: BunnyPermissionName[] = [];
  for (const permission of [
    "Read",
    "Statistics",
    "DnsZone.Read",
    "PullZone.Read",
  ] as const) {
    if (
      checks.some(
        (check) =>
          check.permission === permission &&
          check.status === "missing-permission",
      )
    ) {
      missing.push(permission);
    }
  }
  return missing;
}

function classifyPermissionProbeFailure(
  id: BunnyPermissionCheckId,
  error: unknown,
): BunnyPermissionCheck {
  const meta = permissionCheckMeta.find((entry) => entry.id === id)!;
  const failure = providerFailure(error);
  return {
    ...meta,
    status: isBunnyMissingPermissionFailure(failure)
      ? "missing-permission"
      : "unavailable",
    failure,
  };
}

/**
 * Non-destructive read-only probe of the Bunny scoped API key permissions
 * required by the manager: list apps (Read), read one app (Read), statistics
 * charts with fromDate and granularity (Statistics), cost summary (Statistics)
 * and product boundaries, even when app listing fails or returns no apps.
 */
export async function probeBunnyPermissions(
  client: BunnyPermissionProbeClient,
  options: ProbeBunnyPermissionsOptions = {},
): Promise<BunnyPermissionsReport> {
  const checkedAt = (options.now ?? Date.now)();
  const signal = options.signal;
  const preferredAppId = options.preferredAppId?.trim() || null;

  const scopeChecks = client.checkKeyScopes(options.zones, signal);
  let listCheck: BunnyPermissionCheck;
  let listedApps: Array<{ id: string }> | null = null;
  try {
    listedApps = await client.listApps(signal);
    listCheck = {
      id: "listApps",
      label: "List apps",
      permission: "Read",
      status: "ok",
    };
  } catch (error) {
    listCheck = classifyPermissionProbeFailure("listApps", error);
  }

  const probedAppId =
    listedApps !== null
      ? preferredAppId && listedApps.some((app) => app.id === preferredAppId)
        ? preferredAppId
        : (listedApps[0]?.id ?? null)
      : preferredAppId;

  if (probedAppId === null) {
    const detail =
      listedApps !== null
        ? "No Magic Containers apps exist in the account yet to probe."
        : "Skipped because app inventory could not be listed.";
    const checks: BunnyPermissionCheck[] = [
      listCheck,
      {
        id: "getApp",
        label: "Read app",
        permission: "Read",
        status: "skipped",
        detail,
      },
      {
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "skipped",
        detail,
      },
      {
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "skipped",
        detail,
      },
      ...(await scopeChecks),
    ];
    return {
      checkedAt,
      probedAppId: null,
      checks,
      missingPermissions: missingBunnyPermissions(checks),
    };
  }

  const chartsRange: BunnyChartsQuery = {
    from: new Date(checkedAt - 15 * 60_000),
    to: new Date(checkedAt),
    granularity: "Minute",
  };
  const [appCheck, chartsCheck, summaryCheck] = await Promise.all([
    client.getApp(probedAppId, signal).then(
      (): BunnyPermissionCheck => ({
        id: "getApp",
        label: "Read app",
        permission: "Read",
        status: "ok",
      }),
      (error) => classifyPermissionProbeFailure("getApp", error),
    ),
    client.getCharts(probedAppId, chartsRange, signal).then(
      (): BunnyPermissionCheck => ({
        id: "getCharts",
        label: "Metrics charts",
        permission: "Statistics",
        status: "ok",
      }),
      (error) => classifyPermissionProbeFailure("getCharts", error),
    ),
    client.getSummary(probedAppId, signal).then(
      (): BunnyPermissionCheck => ({
        id: "getSummary",
        label: "Cost summary",
        permission: "Statistics",
        status: "ok",
      }),
      (error) => classifyPermissionProbeFailure("getSummary", error),
    ),
  ]);

  const checks: BunnyPermissionCheck[] = [
    listCheck,
    appCheck,
    chartsCheck,
    summaryCheck,
    ...(await scopeChecks),
  ];
  return {
    checkedAt,
    probedAppId,
    checks,
    missingPermissions: missingBunnyPermissions(checks),
  };
}

export interface ExtraContainerReadinessProbe {
  type: "tcp" | "http";
  port: number;
  path?: string;
  initialDelaySeconds?: number;
  periodSeconds?: number;
  timeoutSeconds?: number;
  failureThreshold?: number;
}

export interface ExtraContainerVolumeMount {
  volumeName: string;
  mountPath: string;
}

export interface ExtraContainerRequest {
  name: string;
  registryId: string;
  image: { namespace: string; name: string; tag: string; digest: string };
  environment?: Readonly<Record<string, string>>;
  cpuMillis?: number;
  memoryMiB?: number;
  readinessProbe?: ExtraContainerReadinessProbe;
  volumeMounts?: readonly ExtraContainerVolumeMount[];
}

export interface AppVolumeRequest {
  name: string;
  sizeGb: number;
  runnerMountPath?: string;
}

export interface RunnerAppRequest {
  /** The planned runner name, recorded before the request is sent. */
  name: string;
  /** Region code from Bunny's dashboard. */
  region: string;
  /** Registry ID from Bunny's dashboard. The manager's key can't list registries. */
  registryId: string;
  image: { namespace: string; name: string; tag: string; digest?: string };
  environment: Readonly<Record<string, string>>;
  terminationGracePeriodSeconds: number;
  /** Optional sidecar containers deployed alongside the primary `runner` container. */
  extraContainers?: readonly ExtraContainerRequest[];
  /** Optional persistent volumes (at most 2 per app, 1..100 GB each). */
  volumes?: readonly AppVolumeRequest[];
  /** Number of Buildkite runner containers inside each pod (default 1; 1 agent per container, each gets its own 10 GiB disk). */
  runnerContainers?: number;
  /** Number of pod replicas for this app in the target region (default 1). */
  replicas?: number;
}

/** Names are local to one pod. Each replica gets the same runner slots. */
export function runnerContainerNames(runnerContainers: number) {
  return runnerContainers === 1
    ? ["runner"]
    : Array.from({ length: runnerContainers }, (_, i) => `runner-${i + 1}`);
}

export function packedAgentName(base: string, slot: number) {
  return `${base}-c${slot}`;
}

/** Check whether an app's containers match the expected runner and extra container digests. */
export function allContainersMatchDigests(
  appContainers: readonly { name: string; imageDigest: string | null }[],
  runnerDigest: string | null | undefined,
  extraContainers: readonly { name: string; image: { digest: string } }[] = [],
  runnerContainers = appContainers.length - extraContainers.length,
): boolean {
  if (
    runnerContainers < 1 ||
    appContainers.length !== runnerContainers + extraContainers.length ||
    new Set(appContainers.map((container) => container.name)).size !==
      appContainers.length
  )
    return false;
  const runners = new Set(runnerContainerNames(runnerContainers));
  const extras = new Map(
    extraContainers.map((extra) => [extra.name, extra.image.digest]),
  );
  return (
    extras.size === extraContainers.length &&
    appContainers.every(({ name, imageDigest }) =>
      runners.has(name)
        ? !runnerDigest || runnerDigest === imageDigest
        : extras.has(name) && extras.get(name) === imageDigest,
    )
  );
}

const appNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const containerLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const mountPathPattern = /^\/[^\0]*$/;
// Use Bunny's image grammar with lowercase Docker repository names and namespaces.
const registryIdPattern = /^(?:[0-9]{1,20}|dockerhub|github)$/;
const imagePrefixPattern = /^[a-z0-9][a-z0-9./_-]*$/;
const imagePartPattern = /^[a-z0-9]+(?:[./_-]{1,2}[a-z0-9]+)*$/;
const imageTagPattern = /^[a-zA-Z0-9]+(?:[._-]{1,2}[a-zA-Z0-9]+)*$/;

function validImagePart(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 100 &&
    imagePartPattern.test(value)
  );
}

function validImageTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 100 &&
    imageTagPattern.test(value)
  );
}

const digestPattern = /^sha256:[0-9a-f]{64}$/;
const environmentNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const fieldPattern = /^[A-Za-z0-9_.$[\]-]{1,128}$/;

function validMountPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length >= 2 &&
    path.length <= 256 &&
    mountPathPattern.test(path) &&
    !path.split("/").some((segment) => segment === "..")
  );
}

function validateRunnerApp(request: RunnerAppRequest): void {
  const { image, environment } = request;
  const validBase =
    typeof request.name === "string" &&
    appNamePattern.test(request.name) &&
    typeof request.region === "string" &&
    /^[A-Za-z0-9-]{1,32}$/.test(request.region) &&
    typeof request.registryId === "string" &&
    /^[\x21-\x7e]{1,128}$/.test(request.registryId) &&
    typeof image.namespace === "string" &&
    imagePartPattern.test(image.namespace) &&
    typeof image.name === "string" &&
    imagePartPattern.test(image.name) &&
    typeof image.tag === "string" &&
    image.tag.length <= 128 &&
    imageTagPattern.test(image.tag) &&
    (image.digest === undefined ||
      (typeof image.digest === "string" && digestPattern.test(image.digest))) &&
    Number.isSafeInteger(request.terminationGracePeriodSeconds) &&
    // Bunny's schema caps the grace period at 300 seconds.
    request.terminationGracePeriodSeconds >= 1 &&
    request.terminationGracePeriodSeconds <= 300 &&
    Object.entries(environment).every(
      ([name, value]) =>
        environmentNamePattern.test(name) &&
        typeof value === "string" &&
        !value.includes("\0"),
    );
  if (!validBase) throw invalidWrite();

  const volumes = request.volumes ?? [];
  if (!Array.isArray(volumes) || volumes.length > 2) throw invalidWrite();
  const volumeNames = new Set<string>();
  const runnerMountPaths = new Set<string>();
  for (const volume of volumes) {
    if (
      typeof volume.name !== "string" ||
      !containerLabelPattern.test(volume.name) ||
      volumeNames.has(volume.name) ||
      !Number.isSafeInteger(volume.sizeGb) ||
      volume.sizeGb < 1 ||
      volume.sizeGb > 100
    ) {
      throw invalidWrite();
    }
    if (volume.runnerMountPath !== undefined && volume.runnerMountPath !== "") {
      if (
        !validMountPath(volume.runnerMountPath) ||
        runnerMountPaths.has(volume.runnerMountPath)
      ) {
        throw invalidWrite();
      }
      runnerMountPaths.add(volume.runnerMountPath);
    }
    volumeNames.add(volume.name);
  }

  const runnerContainers = request.runnerContainers ?? 1;
  const replicas = request.replicas ?? 1;
  if (
    !Number.isSafeInteger(runnerContainers) ||
    runnerContainers < 1 ||
    runnerContainers > 32
  )
    throw invalidWrite();
  if (!Number.isSafeInteger(replicas) || replicas < 1 || replicas > 100)
    throw invalidWrite();

  const extraContainers = request.extraContainers ?? [];
  if (!Array.isArray(extraContainers) || extraContainers.length > 4)
    throw invalidWrite();
  const containerNames = new Set(runnerContainerNames(runnerContainers));
  for (const extra of extraContainers) {
    const validExtra =
      typeof extra.name === "string" &&
      containerLabelPattern.test(extra.name) &&
      !containerNames.has(extra.name) &&
      typeof extra.registryId === "string" &&
      /^[\x21-\x7e]{1,128}$/.test(extra.registryId) &&
      typeof extra.image.namespace === "string" &&
      imagePartPattern.test(extra.image.namespace) &&
      typeof extra.image.name === "string" &&
      imagePartPattern.test(extra.image.name) &&
      typeof extra.image.tag === "string" &&
      extra.image.tag.length <= 128 &&
      imageTagPattern.test(extra.image.tag) &&
      typeof extra.image.digest === "string" &&
      digestPattern.test(extra.image.digest) &&
      (extra.environment === undefined ||
        Object.entries(extra.environment).every(
          ([name, value]) =>
            environmentNamePattern.test(name) &&
            typeof value === "string" &&
            !value.includes("\0"),
        )) &&
      (extra.readinessProbe === undefined ||
        ((extra.readinessProbe.type === "tcp" ||
          extra.readinessProbe.type === "http") &&
          Number.isSafeInteger(extra.readinessProbe.port) &&
          extra.readinessProbe.port >= 1 &&
          extra.readinessProbe.port <= 65_535 &&
          (extra.readinessProbe.type !== "http" ||
            extra.readinessProbe.path === undefined ||
            (typeof extra.readinessProbe.path === "string" &&
              extra.readinessProbe.path.startsWith("/") &&
              !extra.readinessProbe.path.includes("\0"))) &&
          [
            extra.readinessProbe.initialDelaySeconds,
            extra.readinessProbe.periodSeconds,
            extra.readinessProbe.timeoutSeconds,
            extra.readinessProbe.failureThreshold,
          ].every(
            (value) =>
              value === undefined ||
              (Number.isSafeInteger(value) && value >= 1 && value <= 3_600),
          )));
    if (!validExtra) throw invalidWrite();
    const mountPaths = new Set<string>();
    for (const mount of extra.volumeMounts ?? []) {
      if (
        !volumeNames.has(mount.volumeName) ||
        !validMountPath(mount.mountPath) ||
        mountPaths.has(mount.mountPath)
      ) {
        throw invalidWrite();
      }
      mountPaths.add(mount.mountPath);
    }
    containerNames.add(extra.name);
  }
}

function inspectBunnyError(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return {};
  const error = body as Record<string, unknown>;
  // Keep validation field names and an app ID. Messages can echo submitted values.
  const fields = Array.isArray(error.errors)
    ? error.errors.flatMap((item) => {
        const field =
          typeof item === "object" && item !== null
            ? (item as Record<string, unknown>).field
            : null;
        return typeof field === "string" && fieldPattern.test(field)
          ? [field]
          : [];
      })
    : [];
  const appId =
    typeof error.id === "string" && /^[a-z0-9_-]{1,128}$/i.test(error.id)
      ? error.id
      : undefined;
  // An ID still indicates a partial save when its format prevents exposing it.
  return {
    uncertain: error.id != null,
    ...(fields.length ? { fields } : {}),
    ...(appId ? { appId } : {}),
  };
}

/**
 * Runner creation and deletion. Every call sends exactly one request. After a
 * failure marked uncertain, find the app by name with BunnyClient.listApps, or
 * read it with getApp, before deciding to send again.
 */
export class BunnyWriteClient {
  #accessKey: string;
  #fetch: ProviderFetch;
  readonly #http: ReturnType<typeof providerHttp>;
  #writeTimeoutMs?: number | undefined;

  constructor(options: BunnyClientOptions) {
    if (
      typeof options.accessKey !== "string" ||
      !/^[\x21-\x7e]+$/.test(options.accessKey)
    ) {
      throw new ProviderError("invalid-request");
    }
    this.#accessKey = options.accessKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#http = providerHttp(options.meter);
    this.#writeTimeoutMs = options.writeTimeoutMs;
  }

  /** Create one runner app (single or multi-container packed pods, with optional replicas, sidecars, and volumes), and deploy it. */
  async createRunnerApp(request: RunnerAppRequest): Promise<{ id: string }> {
    validateRunnerApp(request);
    const { image } = request;
    const runnerContainers = request.runnerContainers ?? 1;
    const replicas = request.replicas ?? 1;
    const volumes = request.volumes ?? [];
    const extraContainers = request.extraContainers ?? [];
    const runnerVolumeMounts = volumes
      .filter(
        (volume) =>
          typeof volume.runnerMountPath === "string" &&
          volume.runnerMountPath.length > 0,
      )
      .map((volume) => ({
        name: volume.name,
        mountPath: volume.runnerMountPath!,
      }));
    const baseAgentName =
      request.environment.BUILDKITE_AGENT_NAME ?? request.name;
    const runnerNames = runnerContainerNames(runnerContainers);
    const runnerTemplates =
      runnerContainers === 1
        ? [
            {
              name: "runner",
              imageNamespace: image.namespace,
              imageName: image.name,
              imageTag: image.tag,
              ...(image.digest !== undefined
                ? { imageDigest: image.digest }
                : {}),
              imageRegistryId: request.registryId,
              imagePullPolicy: "ifNotPresent",
              environmentVariables: Object.entries(request.environment).map(
                ([name, value]) => ({ name, value }),
              ),
              endpoints: [],
              volumeMounts: runnerVolumeMounts,
            },
          ]
        : Array.from(runnerNames, (containerName, index) => {
            const containerEnv: Record<string, string> = {
              ...request.environment,
              BUILDKITE_AGENT_NAME: packedAgentName(baseAgentName, index + 1),
              BUILDKITE_AGENT_SPAWN: "1",
            };
            return {
              name: containerName,
              imageNamespace: image.namespace,
              imageName: image.name,
              imageTag: image.tag,
              ...(image.digest !== undefined
                ? { imageDigest: image.digest }
                : {}),
              imageRegistryId: request.registryId,
              imagePullPolicy: "ifNotPresent",
              environmentVariables: Object.entries(containerEnv).map(
                ([name, value]) => ({ name, value }),
              ),
              endpoints: [],
              volumeMounts: runnerVolumeMounts,
            };
          });
    const extraTemplates = extraContainers.map((extra) => ({
      name: extra.name,
      imageNamespace: extra.image.namespace,
      imageName: extra.image.name,
      imageTag: extra.image.tag,
      imageDigest: extra.image.digest,
      imageRegistryId: extra.registryId,
      imagePullPolicy: "ifNotPresent",
      environmentVariables: Object.entries(extra.environment ?? {}).map(
        ([name, value]) => ({ name, value }),
      ),
      endpoints: [],
      volumeMounts: (extra.volumeMounts ?? []).map((mount) => ({
        name: mount.volumeName,
        mountPath: mount.mountPath,
      })),
      ...(extra.readinessProbe
        ? {
            probes: {
              readiness:
                extra.readinessProbe.type === "http"
                  ? {
                      type: "http",
                      port: extra.readinessProbe.port,
                      httpGet: { path: extra.readinessProbe.path ?? "/" },
                      ...(extra.readinessProbe.initialDelaySeconds !== undefined
                        ? {
                            initialDelaySeconds:
                              extra.readinessProbe.initialDelaySeconds,
                          }
                        : {}),
                      ...(extra.readinessProbe.periodSeconds !== undefined
                        ? { periodSeconds: extra.readinessProbe.periodSeconds }
                        : {}),
                      ...(extra.readinessProbe.timeoutSeconds !== undefined
                        ? {
                            timeoutSeconds: extra.readinessProbe.timeoutSeconds,
                          }
                        : {}),
                      ...(extra.readinessProbe.failureThreshold !== undefined
                        ? {
                            failureThreshold:
                              extra.readinessProbe.failureThreshold,
                          }
                        : {}),
                    }
                  : {
                      type: "tcp",
                      port: extra.readinessProbe.port,
                      ...(extra.readinessProbe.initialDelaySeconds !== undefined
                        ? {
                            initialDelaySeconds:
                              extra.readinessProbe.initialDelaySeconds,
                          }
                        : {}),
                      ...(extra.readinessProbe.periodSeconds !== undefined
                        ? { periodSeconds: extra.readinessProbe.periodSeconds }
                        : {}),
                      ...(extra.readinessProbe.timeoutSeconds !== undefined
                        ? {
                            timeoutSeconds: extra.readinessProbe.timeoutSeconds,
                          }
                        : {}),
                      ...(extra.readinessProbe.failureThreshold !== undefined
                        ? {
                            failureThreshold:
                              extra.readinessProbe.failureThreshold,
                          }
                        : {}),
                    },
            },
          }
        : {}),
    }));
    const { status, data } = await this.#http.write({
      url: new URL("apps", apiRoot),
      method: "POST",
      purpose: "scaling",
      fetch: this.#fetch,
      timeoutMs: this.#writeTimeoutMs,
      headers: { AccessKey: this.#accessKey },
      body: {
        name: request.name,
        runtimeType: "shared",
        autoScaling: { min: replicas, max: replicas },
        regionSettings: {
          requiredRegionIds: [request.region],
          allowedRegionIds: [request.region],
          maxAllowedRegions: 1,
        },
        terminationGracePeriodSeconds: request.terminationGracePeriodSeconds,
        deploy: true,
        containerTemplates: [...runnerTemplates, ...extraTemplates],
        volumes: volumes.map((volume) => ({
          name: volume.name,
          size: volume.sizeGb,
        })),
      },
      // Bunny documents 409 for a reached application count limit.
      classify: (status) =>
        status === 409
          ? "quota"
          : status === 422
            ? "invalid-request"
            : undefined,
      inspectError: inspectBunnyError,
    });
    const id =
      typeof data === "object" && data !== null
        ? (data as Record<string, unknown>).id
        : undefined;
    if (typeof id !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(id)) {
      // Bunny accepted the request, so the app may exist without a usable ID.
      throw new ProviderWriteError("invalid-response", status, {
        uncertain: true,
      });
    }
    return { id };
  }

  /**
   * Request deletion of one app. Bunny accepts it and deletes asynchronously,
   * so read the app until it returns not-found. A not-found here means the app
   * was already gone.
   */
  async deleteApp(appId: string): Promise<void> {
    if (typeof appId !== "string" || !/^[a-z0-9_-]+$/i.test(appId))
      throw invalidWrite();
    await this.#http.write({
      url: new URL(appPath(appId), apiRoot),
      method: "DELETE",
      purpose: "scaling",
      fetch: this.#fetch,
      timeoutMs: this.#writeTimeoutMs,
      headers: { AccessKey: this.#accessKey },
    });
  }
}

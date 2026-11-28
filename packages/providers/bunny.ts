import { ProviderError, readProviderJson, type ProviderFetch } from "./http.ts";

const apiRoot = "https://api.bunny.net/mc/";
const pageSize = 100;
const maxAppPages = 100;
const maxLogEntries = 1_000;
const maxLogOffset = 2_147_483_647;

interface BunnyClientOptions {
  accessKey: string;
  fetch?: ProviderFetch;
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
  if (!/^[a-z0-9_-]+$/i.test(appId)) throw new ProviderError("invalid-request");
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
      outboundBytesPerSecond: optionalQuantity(limits.outboundBandwidthBytesPerSecond),
    },
    regions: items(overview.regions).map((item) => {
      const region = record(item);
      return { region: text(region.region), pods: items(region.pods).map(parsePod) };
    }),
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
    return { volume, region: text(series.region), buckets: buckets(series.chart) };
  });
}

function parseRelease(value: unknown) {
  const release = record(value);
  if (typeof release.rolledBack !== "boolean") throw new ProviderError("invalid-response");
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
  const labels = log.labels == null ? {} : record(log.labels);
  return {
    id: text(log.logId),
    timestamp: timestamp(log.timestamp),
    pod: optionalText(labels.pod),
    container: optionalText(labels.container),
    message: typeof log.message === "string" ? log.message : JSON.stringify(log.message),
  };
}

export class BunnyClient {
  #accessKey: string;
  #fetch: ProviderFetch;

  constructor(options: BunnyClientOptions) {
    if (typeof options.accessKey !== "string" || !/^[\x21-\x7e]+$/.test(options.accessKey)) {
      throw new ProviderError("invalid-request");
    }
    this.#accessKey = options.accessKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async #read(path: string, query?: URLSearchParams) {
    const url = new URL(path, apiRoot);
    if (query) url.search = query.toString();
    return readProviderJson({
      url,
      fetch: this.#fetch,
      headers: { AccessKey: this.#accessKey },
    });
  }

  async listApps() {
    const apps: ReturnType<typeof parseAppItem>[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    const query = new URLSearchParams({ limit: String(pageSize) });
    let expectedTotal: number | null = null;
    for (let page = 0; page < maxAppPages; page++) {
      const result = record(await this.#read("apps", query));
      const pageTotal = result.meta == null ? null : optionalCount(record(result.meta).totalItems);
      expectedTotal ??= pageTotal;
      if (pageTotal !== null && pageTotal !== expectedTotal) throw new ProviderError("invalid-response");
      for (const item of items(result.items)) {
        const app = parseAppItem(item);
        if (ids.has(app.id)) throw new ProviderError("invalid-response");
        ids.add(app.id);
        apps.push(app);
      }
      const cursor = optionalText(result.cursor);
      if (cursor === null) {
        if (expectedTotal === null ? result.cursor === undefined : apps.length !== expectedTotal) {
          throw new ProviderError("invalid-response");
        }
        return apps;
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
    if (!["Minute", "Hourly", "Daily"].includes(options.granularity)) {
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
    for (const field of ["pod", "container"] as const) {
      const value = options[field];
      if (value === undefined) continue;
      if (!value.trim() || value.includes(",")) throw new ProviderError("invalid-request");
      query.set(field, value);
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

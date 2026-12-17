import type { WorkOrders } from "./work-orders.ts";
import { RateLimiter } from "./app.ts";
import { providerErrorKind } from "../../../packages/providers/http.ts";
import {
  authenticateRunner,
  noteRejectedBootstrap,
  rotateRunnerCredential,
} from "../../../packages/control/store/runner-credentials.ts";
import type { BatchRunner } from "../../../packages/control/store/batch.ts";
import {
  findTelemetryRunner,
  podInApp,
  recordJobResources,
  type JobResources,
  type TelemetryRunner,
} from "../../../packages/control/store/telemetry.ts";

/** A report may be at most this big. */
const maxBodyBytes = 4096;
/** A pod's reported detail is shown while its last report is this fresh. */
const freshMs = 60_000;
/** Each runner may report this often on average, with a small burst. */
const refillMs = 5_000;
const burst = 3;
/** A token's runner is remembered this long, so a deleted runner's token stops working within it. */
const knownMs = 45_000;
/** Token lookups that miss that memory are limited to this many a second, with a burst, so a flood of made-up tokens can't load the database. */
const lookupsPerSecond = 20;
const lookupBurst = 100;

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const podPattern = /^[A-Za-z0-9._-]{1,128}$/;
const jobPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const executablePattern = /^[A-Za-z0-9._+-]{1,32}$/;
const textDecoder = new TextDecoder();

/** How the runner enforces configured CPU/memory limits. */
export type LimitEnforcement = "cgroup-v2" | "supervisor" | "none";

const validLimitEnforcement = new Set<string>([
  "cgroup-v2",
  "supervisor",
  "none",
]);

/** What a runner reported about its pod. Every value is the runner's own claim. */
export interface ReportedDetail {
  receivedAt: number;
  memoryBytes: number | null;
  memoryPressure: number | null;
  oomKills: number | null;
  throttledSeconds: number | null;
  buildsBytes: number | null;
  leftovers: string[];
  limitEnforcement?: LimitEnforcement;
  cleanupOutcome?: "ok" | "failed" | null;
  postCleanupBytes?: number | null;
  ephemeralUsedBytes?: number | null;
  job: {
    id: string;
    peakMemoryBytes: number | null;
    cpuSeconds: number | null;
  } | null;
}

/**
 * The latest report per pod, kept in memory only. Scaling, drains, budgets
 * and cost never read it.
 */
export class TelemetryStore {
  readonly #latest = new Map<string, ReportedDetail>();
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  readonly #known = new Map<string, { runner: TelemetryRunner; at: number }>();
  #lookups = { tokens: lookupBurst, at: 0 };

  constructor(private readonly now: () => number) {}

  /** The runner a token's digest belonged to within the last few seconds. */
  known(hash: string): TelemetryRunner | null {
    const entry = this.#known.get(hash);
    if (!entry || this.now() - entry.at > knownMs) {
      this.#known.delete(hash);
      return null;
    }
    return entry.runner;
  }

  remember(hash: string, runner: TelemetryRunner): void {
    const now = this.now();
    if (this.#known.size > 10_000)
      for (const [key, entry] of this.#known)
        if (now - entry.at > knownMs) this.#known.delete(key);
    this.#known.set(hash, { runner, at: now });
  }

  /** Take one database lookup for a token not remembered; false while too many are being made. */
  lookup(): boolean {
    const now = this.now();
    const tokens = Math.min(
      lookupBurst,
      this.#lookups.tokens +
        ((now - this.#lookups.at) / 1000) * lookupsPerSecond,
    );
    this.#lookups = { tokens: tokens >= 1 ? tokens - 1 : tokens, at: now };
    return tokens >= 1;
  }

  /** A pod's reported detail while fresh, or null. */
  latest(podId: string): ReportedDetail | null {
    const detail = this.#latest.get(podId);
    if (!detail) return null;
    if (this.now() - detail.receivedAt > freshMs) {
      this.#latest.delete(podId);
      return null;
    }
    return detail;
  }

  record(podId: string, detail: ReportedDetail): void {
    // Pods that stopped reporting are dropped as new ones arrive, so the map stays small.
    if (this.#latest.size > 1_000) {
      for (const [id, entry] of this.#latest)
        if (detail.receivedAt - entry.receivedAt > freshMs)
          this.#latest.delete(id);
    }
    this.#latest.set(podId, detail);
  }

  /** Take one report from a runner's allowance; false when it is reporting too often. */
  allow(runnerId: string): boolean {
    const now = this.now();
    const bucket = this.#buckets.get(runnerId) ?? { tokens: burst, at: now };
    const tokens = Math.min(
      burst,
      bucket.tokens + (now - bucket.at) / refillMs,
    );
    if (tokens < 1) {
      this.#buckets.set(runnerId, { tokens, at: now });
      return false;
    }
    this.#buckets.set(runnerId, { tokens: tokens - 1, at: now });
    // Forget runners that went quiet, so the map stays small.
    if (this.#buckets.size > 10_000) {
      for (const [id, entry] of this.#buckets)
        if (now - entry.at > 10 * refillMs * burst) this.#buckets.delete(id);
    }
    return true;
  }
}

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function count(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw new Refused(400, `invalid-${field}`);
  }
  return value;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Refused(400, `invalid-${field}`);
  return value as Record<string, unknown>;
}

async function readBody(request: Request): Promise<string> {
  const length = Number(request.headers.get("Content-Length") ?? "0");
  if (length > maxBodyBytes) throw new Refused(413, "too-large");
  if (!request.body) throw new Refused(400, "invalid-body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBodyBytes) {
      await reader.cancel();
      throw new Refused(413, "too-large");
    }
    chunks.push(value);
  }
  return textDecoder.decode(
    chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
  );
}

/**
 * `POST /v1/telemetry`: a runner's report about its own pod. It takes only a
 * bearer token unique to that runner, no cookies and at most 4 KB. The token
 * must belong to a live runner and the pod to that runner's app. Each runner
 * is rate-limited. Reports grant no reads and trigger nothing.
 */
function parseBody(text: string) {
  try {
    return object(JSON.parse(text), "body");
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused(400, "invalid-body");
  }
}

export function createTelemetryRoute(options: {
  store: BatchRunner;
  telemetry: TelemetryStore;
  workOrders?: WorkOrders;
  /**
   * The pods Bunny lists for an app right now. Stored pods come from closed chart minutes, so a pod
   * younger than its first collection is checked here instead.
   */
  livePods?: (appId: string) => Promise<readonly string[]>;
  log?: (event: string, detail: Record<string, string>) => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const proofs = new RateLimiter(30, 60_000, now);
  const workProofs = new RateLimiter(60, 60_000, now);
  const failures = new RateLimiter(60, 60_000, now);
  // Admission hints only. A shared proxy's failure budget must not interrupt
  // established runners. Every request still checks live authorization in the store.
  const established = new Set<string>();
  function remember(key: string) {
    established.delete(key);
    if (established.size >= 10_000)
      established.delete(established.values().next().value!);
    established.add(key);
  }
  const digest = (token: string) =>
    new Bun.CryptoHasher("sha256").update(token).digest();
  const limited = (wait: number) =>
    Response.json(
      { error: "rate-limited" },
      { status: 429, headers: { "Retry-After": String(wait) } },
    );
  // Share in-flight reads and keep successful lists for a minute. An unavailable list is not evidence of absence.
  const live = new Map<
    string,
    { at: number; pods: Promise<readonly string[]> }
  >();
  // Once a pod is verified to belong to an app, that pairing is immutable; cache it to skip DB lookups on 10s reports.
  const verifiedPods = new Map<string, number>();
  const verifiedPodTtlMs = 10 * 60_000;
  const livePods = (appId: string): Promise<readonly string[]> => {
    const time = now();
    const cached = live.get(appId);
    if (cached && time - cached.at < 60_000) return cached.pods;
    if (live.size > 1_000)
      for (const [key, entry] of live)
        if (time - entry.at >= 60_000) live.delete(key);
    const pods = Promise.resolve()
      .then(() => options.livePods?.(appId) ?? [])
      .catch((error: unknown) => {
        if (live.get(appId)?.pods === pods) live.delete(appId);
        options.log?.("telemetry-live-pods-error", {
          app: appId,
          error: providerErrorKind(error),
        });
        throw new Refused(503, "live-pods-unavailable");
      });
    live.set(appId, { at: time, pods });
    return pods;
  };
  return async function handle(
    request: Request,
    peer: string,
  ): Promise<Response> {
    try {
      if (request.method !== "POST")
        throw new Refused(405, "method-not-allowed");
      // A browser's cookies never authenticate a report.
      if (request.headers.has("Cookie"))
        throw new Refused(400, "cookies-not-accepted");
      const authorization = request.headers.get("Authorization") ?? "";
      const token = authorization.startsWith("Bearer ")
        ? authorization.slice(7)
        : "";
      if (!tokenPattern.test(token)) throw new Refused(401, "invalid-token");
      const path = new URL(request.url).pathname;
      const claim = path === "/v1/runner/claim";
      const work = claim || path === "/v1/runner/report";
      const renew = path === "/v1/runner/renew";
      if (
        !renew &&
        !request.headers
          .get("Content-Type")
          ?.toLowerCase()
          .startsWith("application/json")
      )
        throw new Refused(415, "json-required");
      const text = renew ? "" : await readBody(request);
      const hash = new Uint8Array(digest(token));
      const proof = {
        runnerId: request.headers.get("X-MagicKites-Runner-Id") ?? "",
        appId: request.headers.get("X-MagicKites-App-Id") ?? "",
        hash,
      };
      const key = Buffer.from(hash).toString("hex");
      const identity = (hex: string) =>
        `${proof.runnerId}:${proof.appId}:${hex}`;
      let runner: TelemetryRunner | null;
      if (path.startsWith("/v1/runner/")) {
        if (!podPattern.test(proof.runnerId) || !podPattern.test(proof.appId))
          throw new Refused(401, "invalid-token");
        const hint = identity(key);
        const refund = established.has(hint)
          ? undefined
          : failures.reserve(peer);
        if (typeof refund === "number") return limited(refund);
        const limiter = work ? workProofs : proofs;
        const wait = limiter.blockedFor(key);
        if (wait) {
          refund?.();
          return limited(wait);
        }
        limiter.hit(key);
        const verified = await authenticateRunner(
          options.store,
          proof,
          work
            ? claim
              ? "work-order:claim"
              : "work-order:report"
            : "telemetry:write",
        );
        runner = verified;
        if (runner) {
          refund?.();
          remember(hint);
          if (work && verified) {
            if (!options.workOrders)
              throw new Refused(503, "orders-unavailable");
            return await options.workOrders(
              proof,
              verified,
              claim,
              parseBody(text),
            );
          }
        } else {
          established.delete(hint);
          if (renew) await noteRejectedBootstrap(options.store, proof);
        }
      } else {
        runner = options.telemetry.known(key);
        if (!runner) {
          if (!options.telemetry.lookup()) {
            return Response.json(
              { error: "rate-limited" },
              { status: 429, headers: { "Retry-After": "5" } },
            );
          }
          runner = await findTelemetryRunner(options.store, hash);
          if (runner) options.telemetry.remember(key, runner);
        }
      }
      if (!runner || !runner.appId) throw new Refused(401, "invalid-token");
      if (!options.telemetry.allow(runner.runnerId)) {
        return Response.json(
          { error: "rate-limited" },
          { status: 429, headers: { "Retry-After": "5" } },
        );
      }
      if (renew) {
        const next = await rotateRunnerCredential(options.store, proof);
        established.delete(identity(key));
        if (!next) throw new Refused(401, "invalid-token");
        remember(identity(digest(next).toString("hex")));
        return new Response(next);
      }
      const body = parseBody(text);
      const pod = body.pod;
      if (typeof pod !== "string" || !podPattern.test(pod))
        throw new Refused(400, "invalid-pod");
      // The pod must be one the manager has seen in this runner's app, stored or listed by Bunny now.
      const pairKey = `${runner.appId}\0${pod}`;
      const verifiedAt = verifiedPods.get(pairKey);
      const checkTime = now();
      if (
        verifiedAt === undefined ||
        checkTime - verifiedAt >= verifiedPodTtlMs
      ) {
        if (
          !(await podInApp(options.store, pod, runner.appId)) &&
          !(await livePods(runner.appId)).includes(pod)
        ) {
          throw new Refused(403, "unknown-pod");
        }
        if (verifiedPods.size > 4_000) {
          for (const [k, at] of verifiedPods)
            if (checkTime - at >= verifiedPodTtlMs) verifiedPods.delete(k);
          if (verifiedPods.size > 4_000) verifiedPods.clear();
        }
        verifiedPods.set(pairKey, checkTime);
      }
      const owner: TelemetryRunner = runner;
      const podId: string = pod;

      const sample = object(body.sample ?? {}, "sample");
      const leftovers = sample.leftovers ?? [];
      if (
        !Array.isArray(leftovers) ||
        leftovers.length > 10 ||
        !leftovers.every(
          (name) => typeof name === "string" && executablePattern.test(name),
        )
      ) {
        throw new Refused(400, "invalid-leftovers");
      }
      let limitEnforcement: LimitEnforcement | undefined;
      if (
        sample.limitEnforcement !== undefined &&
        sample.limitEnforcement !== null
      ) {
        if (
          typeof sample.limitEnforcement !== "string" ||
          !validLimitEnforcement.has(sample.limitEnforcement)
        ) {
          throw new Refused(400, "invalid-limit-enforcement");
        }
        limitEnforcement = sample.limitEnforcement as LimitEnforcement;
      }
      let cleanupOutcome: "ok" | "failed" | null | undefined;
      if (Object.hasOwn(sample, "cleanupOutcome")) {
        if (sample.cleanupOutcome === null) cleanupOutcome = null;
        else if (
          sample.cleanupOutcome === "ok" ||
          sample.cleanupOutcome === "failed"
        )
          cleanupOutcome = sample.cleanupOutcome;
        else throw new Refused(400, "invalid-cleanup-outcome");
      }
      const postCleanupBytes = Object.hasOwn(sample, "postCleanupBytes")
        ? count(sample.postCleanupBytes, "sample")
        : undefined;
      const ephemeralUsedBytes = Object.hasOwn(sample, "ephemeralUsedBytes")
        ? count(sample.ephemeralUsedBytes, "sample")
        : undefined;
      let job: ReportedDetail["job"] = null;
      if (body.job !== undefined && body.job !== null) {
        const current = object(body.job, "job");
        if (typeof current.id !== "string" || !jobPattern.test(current.id))
          throw new Refused(400, "invalid-job");
        job = {
          id: current.id,
          peakMemoryBytes: count(current.peakMemoryBytes, "job"),
          cpuSeconds: count(current.cpuSeconds, "job"),
        };
      }
      const finished = body.finished ?? [];
      if (!Array.isArray(finished) || finished.length > 3)
        throw new Refused(400, "invalid-finished");
      const receivedAt = now();
      // An invalid finished record is skipped, not refused, so one bad record can't hold up the runner's reports.
      const jobs: JobResources[] = finished.flatMap((value) => {
        try {
          return [parseFinished(value)];
        } catch (error) {
          if (error instanceof Refused) return [];
          throw error;
        }
      });
      function parseFinished(value: unknown): JobResources {
        const entry = object(value, "finished");
        if (typeof entry.id !== "string" || !jobPattern.test(entry.id))
          throw new Refused(400, "invalid-finished");
        const startedAt = count(entry.startedAt, "finished");
        const finishedAt = count(entry.finishedAt, "finished");
        if (
          startedAt === null ||
          finishedAt === null ||
          !Number.isSafeInteger(startedAt) ||
          !Number.isSafeInteger(finishedAt) ||
          finishedAt < startedAt
        ) {
          throw new Refused(400, "invalid-finished");
        }
        const integer = (field: string) => {
          const number = count(entry[field], "finished");
          return number === null ? null : Math.round(number);
        };
        const diskGrowth = entry.diskGrowthBytes;
        if (
          diskGrowth !== undefined &&
          diskGrowth !== null &&
          (typeof diskGrowth !== "number" || !Number.isSafeInteger(diskGrowth))
        ) {
          throw new Refused(400, "invalid-finished");
        }
        return {
          jobId: entry.id as string,
          runnerId: owner.runnerId,
          poolId: owner.poolId,
          podId,
          startedAt,
          finishedAt,
          peakMemoryBytes: integer("peakMemoryBytes"),
          cpuSeconds: count(entry.cpuSeconds, "finished"),
          diskGrowthBytes: typeof diskGrowth === "number" ? diskGrowth : null,
          oomKills: integer("oomKills"),
          throttledSeconds: count(entry.throttledSeconds, "finished"),
          checkoutSeconds: count(entry.checkoutSeconds, "finished"),
          artifactSeconds: count(entry.artifactSeconds, "finished"),
          reportedAt: receivedAt,
        };
      }

      options.telemetry.record(pod, {
        receivedAt,
        memoryBytes: count(sample.memoryBytes, "sample"),
        memoryPressure: count(sample.memoryPressure, "sample"),
        oomKills: count(sample.oomKills, "sample"),
        throttledSeconds: count(sample.throttledSeconds, "sample"),
        buildsBytes: count(sample.buildsBytes, "sample"),
        leftovers: leftovers as string[],
        ...(limitEnforcement ? { limitEnforcement } : {}),
        ...(cleanupOutcome !== undefined ? { cleanupOutcome } : {}),
        ...(postCleanupBytes !== undefined ? { postCleanupBytes } : {}),
        ...(ephemeralUsedBytes !== undefined ? { ephemeralUsedBytes } : {}),
        job,
      });
      await recordJobResources(options.store, jobs, receivedAt);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof Refused)
        return Response.json({ error: error.code }, { status: error.status });
      return Response.json({ error: "telemetry-unavailable" }, { status: 503 });
    }
  };
}

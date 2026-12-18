import { timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

type Handler = (request: Request) => Promise<Response>;

export interface StaticAsset {
  readonly body: Blob;
  readonly br?: Blob;
  readonly gzip?: Blob;
  readonly type: string;
  /** Content-hashed files may be cached. Everything else is private and uncached. */
  readonly immutable: boolean;
}

export interface ManagerAppOptions {
  publicUrl: string;
  extraHosts?: readonly string[];
  runnerHttpsProxyIps?: readonly string[];
  runnerHttpsProxySecret?: string;
  runnerFailure?(status: number): void;
  /** GitHub sign-in, logout and `GET /v1/session`. */
  auth(request: Request, peer: string): Promise<Response>;
  /** `GET /v1/fleet`, `GET /v1/pools` and `GET /v1/pools/{id}`. */
  fleet: Handler;
  /** Pool creation, the fleet capacity policy, operation submission and status. */
  operations: Handler;
  /** Pool settings: schedule, override, operating limit, scaling policy and ceiling. */
  policies: Handler;
  /** `GET /v1/metrics` and `GET /v1/analytics`. */
  metrics: Handler;
  /** `GET /v1/usage`, `PUT /v1/rate-card`, and `POST /v1/rate-card/retire`. */
  usage: Handler;
  /** `GET /v1/budgets`, budget edits and hold release. */
  budgets: Handler;
  /** Legacy telemetry and supervisor telemetry, renewal and work orders, with runner bearer tokens. */
  telemetry(request: Request, peer: string): Promise<Response>;
  queueEvent?(request: Request, peer: string): Promise<Response>;
  /** `GET /v1/activity`, `GET /v1/alerts` and `GET /v1/runners/{id}/logs`. */
  activity: Handler;
  /** `GET /v1/stream`. */
  stream: Handler;
  /** `GET /v1/releases` and `PUT /v1/pools/{id}/release`. */
  releases: Handler;
  /** `GET /v1/jobs` and `POST /v1/jobs/*`. */
  jobs?: Handler;
  access?: Handler;
  githubSettings?: Handler;
  apiUsage?: Handler;
  /** `GET` and `PUT /v1/settings/runner-sizes`. */
  runnerSizes?: Handler;
  githubEvent?(request: Request, peer: string): Promise<Response>;
  assets: ReadonlyMap<string, StaticAsset>;
  /** False until this manager has applied or confirmed the schema. */
  ready(): boolean;
  startupReason?(): string;
  limits: { login: RateLimiter; denied: RateLimiter };
}

const authRoutes = new Set([
  "/auth/github/start",
  "/auth/github/callback",
  "/auth/logout",
  "/v1/session",
]);
const loginRoutes = new Set(["/auth/github/start", "/auth/github/callback"]);
const contentSecurityPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: https://avatars.githubusercontent.com",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const hashedAsset = /^\/[A-Za-z0-9_.-]+-[a-z0-9]{8}\.(?:js|css)$/;
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

/** Fixed-window counter per key, with a bounded number of tracked keys. */
export class RateLimiter {
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(
    readonly limit: number,
    readonly windowMs: number,
    readonly now: () => number = Date.now,
    readonly maxKeys = 10_000,
  ) {}

  #current(key: string) {
    const now = this.now();
    let window = this.#windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      this.#windows.delete(key);
      if (this.#windows.size >= this.maxKeys) {
        for (const [tracked, { start }] of this.#windows) {
          if (now - start >= this.windowMs) this.#windows.delete(tracked);
        }
        // Still full: forget the oldest key rather than grow without bound.
        if (this.#windows.size >= this.maxKeys)
          this.#windows.delete(this.#windows.keys().next().value!);
      }
      window = { start: now, count: 0 };
      this.#windows.set(key, window);
    }
    return window;
  }

  /** Seconds until the key can try again, or 0 when it is under the limit. */
  blockedFor(key: string): number {
    const window = this.#current(key);
    return window.count < this.limit
      ? 0
      : Math.max(
          1,
          Math.ceil((window.start + this.windowMs - this.now()) / 1000),
        );
  }

  /** Count an in-flight check immediately. Successful checks refund only their original window. */
  reserve(key: string): number | (() => void) {
    const wait = this.blockedFor(key);
    if (wait) return wait;
    const window = this.#current(key);
    window.count++;
    let held = true;
    return () => {
      if (held) window.count--;
      held = false;
    };
  }

  hit(key: string): void {
    this.#current(key).count++;
  }
}

/** Load a `bun build` output directory. Only index.html is served at `/`. */
export async function loadAssets(
  directory: string,
): Promise<Map<string, StaticAsset>> {
  const assets = new Map<string, StaticAsset>();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const extension = entry.name.slice(entry.name.lastIndexOf("."));
    const type = contentTypes[extension];
    if (!type) continue;
    const body = Bun.file(join(directory, entry.name));
    const raw = new Uint8Array(await body.arrayBuffer());
    let br: Blob | undefined;
    let gzip: Blob | undefined;
    if (raw.byteLength >= 512) {
      const compressedBr = brotliCompressSync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
        },
      });
      if (compressedBr.byteLength < raw.byteLength)
        br = new Blob([compressedBr]);
      const compressedGzip = Bun.gzipSync(raw);
      if (compressedGzip.byteLength < raw.byteLength)
        gzip = new Blob([compressedGzip]);
    }
    const asset = {
      body,
      ...(br !== undefined ? { br } : {}),
      ...(gzip !== undefined ? { gzip } : {}),
      type,
    };
    if (entry.name === "index.html")
      assets.set("/", { ...asset, immutable: false });
    else if (hashedAsset.test(`/${entry.name}`))
      assets.set(`/${entry.name}`, { ...asset, immutable: true });
  }
  if (!assets.has("/"))
    throw new Error("The manager UI build has no index.html");
  return assets;
}

function encodingQuality(
  header: string | null,
  encoding: "br" | "gzip",
): number {
  if (!header) return 0;
  let best = 0;
  let explicitZero = false;
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    if (rawName?.trim().toLowerCase() !== encoding) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key?.trim().toLowerCase() === "q" && value !== undefined) {
        const parsed = Number(value.trim());
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (q === 0) explicitZero = true;
    else if (q > best) best = q;
  }
  return explicitZero ? 0 : best;
}

function preferredStaticEncoding(
  request: Request,
  hasBr: boolean,
  hasGzip: boolean,
): "br" | "gzip" | null {
  const header = request.headers.get("Accept-Encoding");
  const brQ = hasBr ? encodingQuality(header, "br") : 0;
  const gzipQ = hasGzip ? encodingQuality(header, "gzip") : 0;
  if (brQ === 0 && gzipQ === 0) return null;
  return brQ >= gzipQ ? "br" : "gzip";
}

function json(
  status: number,
  error: string,
  headers: HeadersInit = {},
  extra: Record<string, unknown> = {},
): Response {
  return Response.json({ error, ...extra }, { status, headers });
}

const startingPageHtml = (failed: boolean) =>
  [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta http-equiv="refresh" content="3">',
    "<title>Starting… · MagicKites</title>",
    "<style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#e2e8f0}main{max-width:26rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .5rem}p{color:#94a3b8;margin:0}</style>",
    failed
      ? "</head><body><main><h1>Startup blocked</h1><p>MagicKites could not connect to its database. Check MagicKites logs."
      : "</head><body><main><h1>Starting…</h1><p>MagicKites is connecting to its database.",
    " This page will reload automatically.</p></main></body></html>",
  ].join("");

const startingPageCsp =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

/** The CDN terminates TLS. Trust only a configured Host, never a forwarded origin. */
function domainRouter(publicUrl: string, extraHosts: readonly string[] = []) {
  const origin = new URL(publicUrl);
  const aliases = new Set(extraHosts);
  return (request: Request, headers?: HeadersInit): URL | Response => {
    const host = request.headers
      .get("Host")
      ?.toLowerCase()
      .replace(/:443$/, "");
    if (!host || (host !== origin.host && !aliases.has(host)))
      return json(421, "invalid-host", headers);
    const incoming = new URL(request.url);
    // Assign the parts so a path such as //other.example can't change the origin.
    const url = new URL(origin);
    url.pathname = incoming.pathname;
    url.search = incoming.search;
    if (host !== origin.host && url.pathname.startsWith("/v1/runner/"))
      return json(421, "invalid-host", headers);
    if (host !== origin.host && url.pathname === "/github/events")
      return json(421, "invalid-host", headers);
    if (
      host !== origin.host &&
      !url.pathname.startsWith("/v1/") &&
      url.pathname !== "/readyz"
    ) {
      const redirect = new Response(null, {
        status: 307,
        ...(headers !== undefined ? { headers } : {}),
      });
      redirect.headers.set("Location", url.href);
      return redirect;
    }
    return url;
  };
}

/**
 * Fallback HTTP handler served while the manager is opening its database.
 * Answers 503 `starting` for API calls and a small auto-retrying HTML page for browsers.
 */
export function createStartingHandler(
  publicUrl: string,
  databaseFailed = () => false,
  extraHosts?: readonly string[],
) {
  const resolve = domainRouter(publicUrl, extraHosts);
  return async function fetch(request: Request): Promise<Response> {
    const baseHeaders = {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
    };
    const target = resolve(request, baseHeaders);
    if (target instanceof Response) return target;
    const { pathname } = target;
    const reason = databaseFailed() ? "startup-database-failed" : "starting";
    const isApi =
      pathname.startsWith("/v1/") ||
      pathname.startsWith("/auth/") ||
      pathname === "/readyz";
    if (isApi) {
      const isFleet =
        pathname === "/v1/fleet" ||
        pathname === "/v1/pools" ||
        (pathname !== "/v1/pools/plan" &&
          /^\/v1\/pools\/[^/]+$/.test(pathname));
      return Response.json(
        isFleet
          ? { error: "fleet-unavailable", reason }
          : { error: "starting", reason },
        { status: 503, headers: { ...baseHeaders, "Retry-After": "5" } },
      );
    }
    const wantsHtml = request.method === "GET" || request.method === "HEAD";
    if (wantsHtml) {
      return new Response(
        request.method === "HEAD"
          ? null
          : startingPageHtml(reason === "startup-database-failed"),
        {
          status: 503,
          headers: {
            ...baseHeaders,
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": startingPageCsp,
            "Retry-After": "5",
          },
        },
      );
    }
    return Response.json(
      { error: "starting", reason },
      {
        status: 503,
        headers: { ...baseHeaders, "Retry-After": "5" },
      },
    );
  };
}

export class BootstrapExhaustedError extends Error {
  constructor(
    readonly attempts: number,
    readonly elapsedMs: number,
  ) {
    super(`Database bootstrap exhausted after ${attempts} attempts`);
    this.name = "BootstrapExhaustedError";
  }
}

const defaultMaxBootstrapWaitMs = 10 * 60 * 1_000;

/**
 * Retry database bootstrap with bounded exponential backoff until it succeeds,
 * aborts (returns null), or exhausts its wait/attempt cap (throws BootstrapExhaustedError).
 */
export async function bootstrapWithBackoff<T>(
  open: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    initialDelayMs?: number;
    maxDelayMs?: number;
    maxWaitMs?: number;
    maxAttempts?: number;
    now?: () => number;
    onRetry?: (attempt: number, delayMs: number) => void;
  } = {},
): Promise<T | null> {
  const initialDelayMs = options.initialDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 15_000;
  const maxWaitMs = options.maxWaitMs ?? defaultMaxBootstrapWaitMs;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let attempt = 0;
  while (!options.signal?.aborted) {
    attempt++;
    try {
      return await open();
    } catch {
      if (options.signal?.aborted) return null;
      const elapsedMs = Math.max(0, now() - startedAt);
      if (
        (options.maxAttempts !== undefined && attempt >= options.maxAttempts) ||
        elapsedMs >= maxWaitMs
      ) {
        throw new BootstrapExhaustedError(attempt, elapsedMs);
      }
      const remainingMs = Math.max(1, maxWaitMs - elapsedMs);
      const delayMs = Math.min(
        maxDelayMs,
        initialDelayMs * 2 ** Math.min(attempt - 1, 5),
        remainingMs,
      );
      options.onRetry?.(attempt, delayMs);
      if (options.signal?.aborted) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  return null;
}

/**
 * The manager's single origin. The CDN terminates TLS, so the handler checks
 * the Host header against PUBLIC_URL and rebuilds the URL on that origin
 * before any handler reads it.
 */
export function createManagerApp(options: ManagerAppOptions) {
  const resolve = domainRouter(options.publicUrl, options.extraHosts);
  const proxySecret = options.runnerHttpsProxySecret
    ? Buffer.from(options.runnerHttpsProxySecret)
    : null;

  function trustedProxy(request: Request, peer: string): boolean {
    if (options.runnerHttpsProxyIps?.includes(peer)) return true;
    const header = request.headers.get("X-MagicKites-Proxy-Secret");
    if (!proxySecret || !header) return false;
    const supplied = Buffer.from(header);
    return (
      supplied.length === proxySecret.length &&
      timingSafeEqual(supplied, proxySecret)
    );
  }

  async function route(
    request: Request,
    peer: string,
  ): Promise<{ response: Response; cacheable: boolean }> {
    const url = resolve(request);
    if (url instanceof Response) return { response: url, cacheable: false };
    if (url.pathname.startsWith("/v1/runner/")) {
      // Before canonicalization, trust the forwarded scheme only from a verified proxy.
      const proxiedHttps =
        request.headers.get("X-Forwarded-Proto") === "https" &&
        trustedProxy(request, peer);
      if (new URL(request.url).protocol !== "https:" && !proxiedHttps)
        return { response: json(400, "https-required"), cacheable: false };
    }
    const canonical = new Request(url, request);
    canonical.headers.delete("X-MagicKites-Proxy-Secret");
    // The browser's Origin remains intact for CSRF checks.
    canonical.headers.set("Host", url.host);
    const path = url.pathname;
    const isOperations =
      path.startsWith("/v1/setup/") ||
      path === "/v1/pools/plan" ||
      (path === "/v1/pools" && request.method === "POST") ||
      /^\/v1\/pools\/[^/]+\/(?:configuration|power)$/.test(path) ||
      path === "/v1/fleet/operations" ||
      (request.method === "DELETE" && /^\/v1\/pools\/[^/]+$/.test(path)) ||
      /^\/v1\/pools\/[^/]+\/operations$/.test(path) ||
      path.startsWith("/v1/operations/") ||
      path === "/v1/policies/fleet";
    const isMetrics = path === "/v1/metrics" || path === "/v1/analytics";
    const isUsage =
      path === "/v1/usage" ||
      path === "/v1/rate-card" ||
      path === "/v1/rate-card/retire";
    const isBudget = path === "/v1/budgets" || path.startsWith("/v1/budgets/");
    const isQueueEvent = path === "/v1/buildkite/events" && options.queueEvent;
    const isTelemetry =
      path === "/v1/telemetry" ||
      path === "/v1/runner/telemetry" ||
      path === "/v1/runner/renew" ||
      path === "/v1/runner/claim" ||
      path === "/v1/runner/report";
    const isActivity =
      path === "/v1/activity" ||
      path === "/v1/alerts" ||
      path === "/v1/alerts/acknowledge" ||
      path === "/v1/alerts/dismiss" ||
      /^\/v1\/runners\/[^/]+\/logs$/.test(path);
    const isStream = path === "/v1/stream";
    const isRelease =
      path === "/v1/releases" || /^\/v1\/pools\/[^/]+\/release$/.test(path);
    const isAccess =
      path === "/v1/settings/api-usage"
        ? options.apiUsage
        : path === "/v1/settings/github-app"
          ? options.githubSettings
          : path === "/v1/settings/runner-sizes"
            ? options.runnerSizes
            : path === "/v1/access" && options.access;
    const isGitHubEvent = path === "/github/events" && options.githubEvent;
    const isJobs =
      Boolean(options.jobs) &&
      (path === "/v1/jobs" || path.startsWith("/v1/jobs/"));
    const isPolicy =
      /^\/v1\/pools\/[^/]+\/(?:settings|schedule|override|operating-limit|scaling-policy|ceiling)$/.test(
        path,
      );
    const isFleet =
      !isOperations &&
      !isPolicy &&
      !isRelease &&
      (path === "/v1/fleet" ||
        path === "/v1/pools" ||
        path.startsWith("/v1/pools/"));

    if (
      isGitHubEvent ||
      isAccess ||
      authRoutes.has(path) ||
      isFleet ||
      isOperations ||
      isPolicy ||
      isMetrics ||
      isUsage ||
      isBudget ||
      isQueueEvent ||
      isTelemetry ||
      isActivity ||
      isStream ||
      isRelease ||
      isJobs
    ) {
      if (!options.ready()) {
        const reason = options.startupReason?.() ?? "starting";
        return {
          response: isFleet
            ? json(503, "fleet-unavailable", { "Retry-After": "5" }, { reason })
            : json(503, "starting", { "Retry-After": "5" }, { reason }),
          cacheable: false,
        };
      }
      if (loginRoutes.has(path)) {
        const wait = options.limits.login.blockedFor(peer);
        if (wait)
          return {
            response: json(429, "rate-limited", {
              "Retry-After": String(wait),
            }),
            cacheable: false,
          };
        options.limits.login.hit(peer);
      }
      // Only credentialed API requests can use the denial budget.
      const credentialedApi =
        (isAccess ||
          isFleet ||
          isOperations ||
          isPolicy ||
          isMetrics ||
          isStream ||
          isUsage ||
          isBudget ||
          isActivity ||
          isRelease ||
          isJobs ||
          path === "/v1/session") &&
        request.headers.has("Cookie");
      if (credentialedApi) {
        const wait = options.limits.denied.blockedFor(peer);
        if (wait)
          return {
            response: json(429, "rate-limited", {
              "Retry-After": String(wait),
            }),
            cacheable: false,
          };
      }

      const response = await (isAccess
        ? isAccess(canonical)
        : isGitHubEvent
          ? isGitHubEvent(canonical, peer)
          : isOperations
            ? options.operations(canonical)
            : isPolicy
              ? options.policies(canonical)
              : isMetrics
                ? options.metrics(canonical)
                : isStream
                  ? options.stream(canonical)
                  : isUsage
                    ? options.usage(canonical)
                    : isBudget
                      ? options.budgets(canonical)
                      : isQueueEvent
                        ? isQueueEvent(canonical, peer)
                        : isTelemetry
                          ? options.telemetry(canonical, peer)
                          : isActivity
                            ? options.activity(canonical)
                            : isRelease
                              ? options.releases(canonical)
                              : isJobs
                                ? options.jobs!(canonical)
                                : isFleet
                                  ? options.fleet(canonical)
                                  : options.auth(canonical, peer));
      if (
        credentialedApi &&
        (response.status === 401 || response.status === 403)
      ) {
        options.limits.denied.hit(peer);
      }
      return { response, cacheable: false };
    }

    const asset = options.assets.get(path);
    if (!asset) return { response: json(404, "not-found"), cacheable: false };
    if (request.method !== "GET" && request.method !== "HEAD") {
      return {
        response: json(405, "method-not-allowed", { Allow: "GET, HEAD" }),
        cacheable: false,
      };
    }
    const headers: Record<string, string> = {
      "Content-Type": asset.type,
      Vary: "Accept-Encoding",
    };
    if (path === "/")
      headers["Content-Security-Policy"] = contentSecurityPolicy;
    const chosen = preferredStaticEncoding(
      request,
      asset.br !== undefined,
      asset.gzip !== undefined,
    );
    if (chosen) headers["Content-Encoding"] = chosen;
    const payload =
      chosen === "br"
        ? asset.br!
        : chosen === "gzip"
          ? asset.gzip!
          : asset.body;
    return {
      response: new Response(request.method === "HEAD" ? null : payload, {
        headers,
      }),
      cacheable: asset.immutable,
    };
  }

  return async function fetch(
    request: Request,
    peer: string,
  ): Promise<Response> {
    let result: { response: Response; cacheable: boolean };
    try {
      result = await route(request, peer);
    } catch {
      result = { response: json(500, "internal-error"), cacheable: false };
    }
    // Rebuild the response so every route gets the same headers, including
    // redirects whose own headers may be immutable.
    const { response, cacheable } = result;
    if (
      response.status >= 400 &&
      new URL(request.url).pathname.startsWith("/v1/runner/")
    )
      options.runnerFailure?.(response.status);
    const headers = new Headers(response.headers);
    headers.set(
      "Cache-Control",
      cacheable ? "public, max-age=31536000, immutable" : "private, no-store",
    );
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Frame-Options", "DENY");
    const contentType = headers.get("Content-Type") ?? "";
    if (
      request.method !== "HEAD" &&
      !headers.has("Content-Encoding") &&
      encodingQuality(request.headers.get("Accept-Encoding"), "gzip") > 0 &&
      contentType.startsWith("application/json") &&
      response.body !== null
    ) {
      const raw = new Uint8Array(await response.arrayBuffer());
      if (raw.byteLength >= 1024) {
        const compressed = Bun.gzipSync(raw);
        if (compressed.byteLength < raw.byteLength) {
          headers.set("Content-Encoding", "gzip");
          if (!headers.get("Vary")?.toLowerCase().includes("accept-encoding"))
            headers.append("Vary", "Accept-Encoding");
          headers.delete("Content-Length");
          return new Response(compressed, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
      }
      return new Response(raw, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

export type ProviderFetch = (url: URL, init: RequestInit) => Promise<Response>;

export type ProviderErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "invalid-request"
  | "rate-limited"
  | "unavailable"
  | "invalid-response";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly status?: number,
    /** Provider-directed delay in milliseconds, when available for a rate-limited read. */
    readonly retryAfterMs?: number,
  ) {
    super(`Provider read failed (${kind})`);
    this.name = "ProviderError";
  }
}

interface ReadOptions {
  url: URL;
  fetch: ProviderFetch;
  headers: HeadersInit;
  getRateLimitDelayMs?: (headers: Headers) => number | undefined;
  // A body is used only for Buildkite GraphQL queries. Do not send mutations here.
  body?: unknown;
}

const attemptTimeoutMs = 5_000;
const totalTimeoutMs = 16_000;
const attempts = 3;

function statusKind(status: number): ProviderErrorKind {
  switch (status) {
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not-found";
    case 429:
      return "rate-limited";
    default:
      return status >= 500 || status === 408 ? "unavailable" : "invalid-request";
  }
}

function retryAfterDelayMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) {
    const delayMs = Number(value) * 1_000;
    return Number.isSafeInteger(delayMs) ? delayMs : undefined;
  }
  const retryDate = Date.parse(value);
  if (Number.isFinite(retryDate)) return Math.max(0, retryDate - Date.now());
}

export async function readProviderResponse(options: ReadOptions): Promise<{ data: unknown; headers: Headers }> {
  const end = performance.now() + totalTimeoutMs;
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body !== undefined) headers.set("Content-Type", "application/json");

  let failure = new ProviderError("unavailable");
  for (let attempt = 0; attempt < attempts; attempt++) {
    const timeLeft = Math.floor(end - performance.now());
    if (timeLeft <= 0) break;
    const signal = AbortSignal.timeout(Math.min(attemptTimeoutMs, timeLeft));

    let response: Response | undefined;
    try {
      response = await options.fetch(options.url, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        headers,
        body,
        signal,
      });
      if (response.ok) return { data: await response.json(), headers: response.headers };
    } catch (error) {
      if (response && error instanceof SyntaxError) {
        throw new ProviderError("invalid-response", response.status);
      }
      failure = new ProviderError("unavailable");
      response = undefined;
    }

    let retryAfterMs = retryAfterDelayMs(response?.headers.get("Retry-After") ?? null);
    if (response) {
      const kind = statusKind(response.status);
      if (kind === "rate-limited") {
        retryAfterMs ??= options.getRateLimitDelayMs?.(response.headers);
      }
      failure = new ProviderError(kind, response.status, kind === "rate-limited" ? retryAfterMs : undefined);
      // Some provider responses contain credentials. Do not consume error bodies.
      void response.body?.cancel().catch(() => {});
    }

    if (failure.kind !== "unavailable" && failure.kind !== "rate-limited") break;
    const delay = retryAfterMs ?? (250 * 2 ** attempt + Math.random() * 100);
    if (attempt === attempts - 1 || delay >= end - performance.now()) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }
  throw failure;
}

export async function readProviderJson(options: ReadOptions): Promise<unknown> {
  return (await readProviderResponse(options)).data;
}

import { setTimeout as sleep } from "node:timers/promises";

export type ProviderFetch = (url: URL, init: RequestInit) => Promise<Response>;

export type ApiPurpose =
  "fleet" | "logs" | "jobs" | "analytics" | "scaling" | "releases" | "setup";
export type ApiKind = "REST" | "GraphQL";
export type ApiOutcome = "success" | "rate-limited" | "error";
/**
 * An error's `cause` is a safe failure class: an HTTP status, `GraphQL error`,
 * `No response` or `Unreadable response`. Never a URL, header or provider message.
 */
export type ApiMeter = (
  purpose: ApiPurpose,
  api?: ApiKind,
) => (outcome: ApiOutcome, headers?: Headers, cause?: string) => void;

type Metered<T> = Omit<T, "meter"> & { purpose: ApiPurpose; api?: ApiKind };

/** Bind the manager meter once. Every Buildkite and Bunny call must name its purpose. */
export function providerHttp(meter?: ApiMeter) {
  const observe = ({ purpose, api }: { purpose: ApiPurpose; api?: ApiKind }) =>
    meter?.(purpose, api);
  return {
    readJson: (options: Metered<ReadOptions>) =>
      readProviderJson({ ...options, meter: observe(options) }),
    readResponse: (options: Metered<ReadOptions>) =>
      readProviderResponse({ ...options, meter: observe(options) }),
    write: (options: Metered<WriteOptions>) =>
      sendProviderWrite({ ...options, meter: observe(options) }),
  };
}

// Report one HTTP attempt, including retries and transport failures. Never
// pass a URL, request headers or a provider payload to the meter.
function report(
  meter: ReturnType<ApiMeter> | undefined,
  response?: Response,
  parsed = false,
  data?: unknown,
  unreadable = false,
) {
  if (!meter) return;
  const errors =
    data && typeof data === "object" && "errors" in data ? data.errors : null;
  const graphqlError = Array.isArray(errors) && errors.length > 0;
  const outcome =
    response?.status === 429
      ? "rate-limited"
      : parsed && response?.ok && !graphqlError
        ? "success"
        : "error";
  const cause =
    outcome !== "error"
      ? undefined
      : !response
        ? "No response"
        : unreadable
          ? "Unreadable response"
          : parsed && response.ok && graphqlError
            ? "GraphQL error"
            : `HTTP ${response.status}`;
  try {
    meter(outcome, response?.headers, cause);
  } catch {
    /* Metrics cannot change a provider result. */
  }
}

export type ProviderErrorKind =
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "invalid-request"
  | "rate-limited"
  | "unavailable"
  | "invalid-response"
  // Write outcomes: the provider's quota refused a creation, or its current
  // state refused the change (for example an agent that is already paused).
  | "quota"
  | "conflict";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly status?: number,
    /** Provider-directed delay in milliseconds, when available for a rate-limited read. */
    readonly retryAfterMs?: number,
    /** An explicitly allowed provider code. Never an arbitrary error message. */
    readonly providerCode?: string,
  ) {
    super(`Provider read failed (${kind})`);
    this.name = "ProviderError";
  }
}

export interface ProviderFailure {
  kind: ProviderErrorKind | "unexpected";
  status?: number;
  providerCode?: string;
}

/** Select the diagnostic fields safe to retain and show. */
export function providerFailure(error: unknown): ProviderFailure {
  if (!(error instanceof ProviderError)) return { kind: "unexpected" };
  return {
    kind: error.kind,
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.providerCode === undefined
      ? {}
      : { providerCode: error.providerCode }),
  };
}

/** Classify provider failures without exposing messages, request details, or bodies. */
export function providerErrorKind(
  error: unknown,
): ProviderErrorKind | "unexpected" {
  return error instanceof ProviderError ? error.kind : "unexpected";
}

interface ReadOptions {
  url: URL;
  fetch: ProviderFetch;
  meter?: ReturnType<ApiMeter> | undefined;
  headers: HeadersInit;
  signal?: AbortSignal | undefined;
  successStatus?: number;
  /** Status-only permission probes must not parse sensitive or unbounded response bodies. */
  discardBody?: boolean;
  getRateLimitDelayMs?: (headers: Headers) => number | undefined;
  /** Low-priority reads may leave retries to the caller's collection schedule. */
  retry?: boolean;
  /** Inspect only the selected response statuses for an allowlisted code. */
  errorCode?: { status: number; read(body: unknown): string | undefined };
  // Some provider reads are documented as POST. Do not send mutations here.
  body?: unknown;
}

const attemptTimeoutMs = 5_000;
const totalTimeoutMs = 16_000;
const drainTimeoutMs = 250;
const attempts = 3;
const digitsPattern = /^\d+$/;
const textDecoder = new TextDecoder();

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
      return status >= 500 || status === 408
        ? "unavailable"
        : "invalid-request";
  }
}

function retryAfterDelayMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (digitsPattern.test(value)) {
    const delayMs = Number(value) * 1_000;
    return Number.isSafeInteger(delayMs) ? delayMs : undefined;
  }
  const retryDate = Date.parse(value);
  if (Number.isFinite(retryDate)) return Math.max(0, retryDate - Date.now());
}

/**
 * Drain a small unread response body to EOF without decoding or retaining bytes so
 * HTTP keep-alive connections can be reused cleanly; cancel oversized, slow, or aborted streams.
 */
async function drainBody(
  response: Response,
  limit = maxErrorBodyBytes,
  signal?: AbortSignal,
  timeoutMs = drainTimeoutMs,
): Promise<void> {
  const body = response.body;
  if (!body || response.bodyUsed) return;
  const contentLength = response.headers.get("Content-Length");
  if (
    signal?.aborted ||
    (contentLength !== null && Number(contentLength) > limit)
  ) {
    await body.cancel().catch(() => {});
    return;
  }
  const reader = body.getReader();
  let cancelPromise: Promise<void> | undefined;
  let aborted = false;
  const cancelReader = () => {
    aborted = true;
    cancelPromise ??= reader.cancel().catch(() => {});
  };
  const timer = setTimeout(cancelReader, timeoutMs);
  signal?.addEventListener("abort", cancelReader, { once: true });
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || aborted) return;
      size += value.byteLength;
      if (size > limit) {
        cancelReader();
        return;
      }
    }
  } catch {
    cancelReader();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancelReader);
    if (cancelPromise) {
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        cancelPromise,
        new Promise<void>((resolve) => {
          cancelTimer = setTimeout(resolve, 50);
        }),
      ]);
      clearTimeout(cancelTimer);
    }
    reader.releaseLock();
  }
}

export async function readProviderResponse(
  options: ReadOptions,
): Promise<{ data: unknown; headers: Headers }> {
  const end = performance.now() + totalTimeoutMs;
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const method = body === undefined ? "GET" : "POST";

  let failure: ProviderError | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const timeLeft = Math.floor(end - performance.now());
    if (timeLeft <= 0 || options.signal?.aborted) break;
    const attemptSignal = AbortSignal.timeout(
      Math.min(attemptTimeoutMs, timeLeft),
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, attemptSignal])
      : attemptSignal;

    let response: Response | undefined;
    try {
      response = await options.fetch(options.url, {
        method,
        redirect: "error",
        headers,
        ...(body !== undefined ? { body } : {}),
        signal,
      });
      if (
        options.successStatus === undefined
          ? response.ok
          : response.status === options.successStatus
      ) {
        const data: unknown = options.discardBody
          ? await drainBody(response, maxErrorBodyBytes, signal)
          : await response.json();
        report(options.meter, response, true, data);
        if (options.signal?.aborted) break;
        return { data, headers: response.headers };
      }
      report(options.meter, response);
    } catch (error) {
      // A response whose body failed to arrive or parse still answered.
      report(options.meter, response, false, undefined, response !== undefined);
      if (options.signal?.aborted) break;
      if (response && error instanceof SyntaxError) {
        throw new ProviderError("invalid-response", response.status);
      }
      failure = undefined;
      response = undefined;
    }

    let retryAfterMs: number | undefined;
    if (response) {
      const kind = statusKind(response.status);
      if (kind === "rate-limited" || kind === "unavailable") {
        retryAfterMs = retryAfterDelayMs(response.headers.get("Retry-After"));
        if (kind === "rate-limited") {
          retryAfterMs ??= options.getRateLimitDelayMs?.(response.headers);
        }
      }
      let providerCode: string | undefined;
      if (options.errorCode?.status === response.status) {
        const checked = await readErrorBody(response, signal);
        if (checked !== "unreadable")
          providerCode = options.errorCode.read(checked.body);
      } else {
        // Some provider responses contain credentials. Drain without decoding or retaining bytes.
        await drainBody(response, maxErrorBodyBytes, signal);
      }
      failure = new ProviderError(
        kind,
        response.status,
        kind === "rate-limited" ? retryAfterMs : undefined,
        providerCode,
      );
    }

    const retryable =
      failure === undefined ||
      failure.kind === "unavailable" ||
      failure.kind === "rate-limited";
    if (options.retry === false || options.signal?.aborted || !retryable) break;
    const delay = retryAfterMs ?? 250 * 2 ** attempt + Math.random() * 100;
    if (attempt === attempts - 1 || delay >= end - performance.now()) break;
    try {
      await sleep(delay, undefined, { signal: options.signal });
    } catch (error) {
      if (!options.signal?.aborted) throw error;
      break;
    }
  }
  if (!options.signal?.aborted && failure) throw failure;
  throw new ProviderError("unavailable");
}

export async function readProviderJson(options: ReadOptions): Promise<unknown> {
  return (await readProviderResponse(options)).data;
}

export interface WriteFailureDetails {
  /**
   * True when the write may have taken effect. Read the affected resource
   * back before sending the write again.
   */
  readonly uncertain: boolean;
  /** An allowlisted provider diagnostic suitable for logs. */
  readonly message?: string;
  /** Sanitized field names from a validation error. */
  readonly fields?: readonly string[];
  /** An app ID the provider returned with an error, for example after a partial save. */
  readonly appId?: string;
}

export class ProviderWriteError extends ProviderError {
  constructor(
    kind: ProviderErrorKind,
    status: number | undefined,
    readonly details: WriteFailureDetails,
    retryAfterMs?: number,
  ) {
    super(kind, status, retryAfterMs);
    this.message = `Provider write failed (${kind})`;
    this.name = "ProviderWriteError";
  }
}

interface WriteOptions {
  url: URL;
  method: "POST" | "PUT" | "DELETE";
  fetch: ProviderFetch;
  meter?: ReturnType<ApiMeter> | undefined;
  headers: HeadersInit;
  body?: unknown;
  signal?: AbortSignal | undefined;
  /** Override the default 10s mutation deadline (primarily for tests). */
  timeoutMs?: number | undefined;
  /** Map provider-specific statuses, such as a quota response, before the defaults. */
  classify?: (status: number) => ProviderErrorKind | undefined;
  /** Extract safe details and check whether the error indicates the write may have applied. */
  inspectError?: (body: unknown) => Partial<WriteFailureDetails>;
}

const writeTimeoutMs = 10_000;
const maxErrorBodyBytes = 16 * 1024;
const maxSuccessBodyBytes = 64 * 1024;

/** Parse a JSON body no larger than the limit. An empty body is undefined. */
async function readBoundedJson(
  response: Response,
  limit: number,
): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw new RangeError("Provider response body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return undefined;
  const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
  const text = textDecoder.decode(bytes);
  return text === "" ? undefined : JSON.parse(text);
}

/** A JSON error body, or `unreadable` when one was declared but couldn't be read in full. */
async function readErrorBody(
  response: Response,
  signal?: AbortSignal,
  keepalive = true,
): Promise<{ body: unknown } | "unreadable"> {
  if (!response.headers.get("Content-Type")?.includes("json")) {
    if (keepalive) await drainBody(response, maxErrorBodyBytes, signal);
    else await response.body?.cancel().catch(() => {});
    return { body: undefined };
  }
  return readBoundedJson(response, maxErrorBodyBytes).then(
    (body) => ({ body }),
    () => "unreadable" as const,
  );
}

/** A write refused locally before anything was sent. */
export function invalidWrite(): ProviderWriteError {
  return new ProviderWriteError("invalid-request", undefined, {
    uncertain: false,
  });
}

/**
 * Send one provider mutation. Writes are never retried here: the caller must
 * read back the resource and decide whether the effect already happened.
 */
export async function sendProviderWrite(
  options: WriteOptions,
): Promise<{ status: number; data: unknown }> {
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body !== undefined) headers.set("Content-Type", "application/json");

  if (options.signal?.aborted)
    throw new ProviderWriteError("unavailable", undefined, {
      uncertain: false,
    });
  const timeout = AbortSignal.timeout(options.timeoutMs ?? writeTimeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  let response: Response;
  try {
    response = await options.fetch(options.url, {
      method: options.method,
      redirect: "error",
      // Bun resends a request on a reused connection that closes before
      // replying. A fresh connection keeps each write to one attempt.
      keepalive: false,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
    });
  } catch {
    report(options.meter);
    throw new ProviderWriteError("unavailable", undefined, { uncertain: true });
  }

  if (response.ok) {
    if (
      response.status === 204 ||
      response.headers.get("Content-Length") === "0"
    ) {
      report(options.meter, response, true);
      await response.body?.cancel().catch(() => {});
      return { status: response.status, data: undefined };
    }
    try {
      const data = await readBoundedJson(response, maxSuccessBodyBytes);
      report(options.meter, response, true, data);
      return { status: response.status, data };
    } catch {
      report(options.meter, response, false, undefined, true);
      // The provider accepted the write, but its answer can't be read.
      throw new ProviderWriteError("invalid-response", response.status, {
        uncertain: true,
      });
    }
  }

  report(options.meter, response);
  const kind =
    options.classify?.(response.status) ?? statusKind(response.status);
  const retryAfterMs =
    kind === "rate-limited"
      ? retryAfterDelayMs(response.headers.get("Retry-After"))
      : undefined;
  const error = options.inspectError
    ? await readErrorBody(response, signal, false)
    : { body: undefined };
  if (!options.inspectError) await response.body?.cancel().catch(() => {});
  const { uncertain: providerUncertain, ...details } =
    options.inspectError && error !== "unreadable"
      ? options.inspectError(error.body)
      : {};
  // A server error or request timeout says nothing about whether the write
  // applied. An unreadable error body can hide evidence that it did.
  const uncertain =
    response.status >= 500 ||
    response.status === 408 ||
    providerUncertain === true ||
    error === "unreadable";
  throw new ProviderWriteError(
    kind,
    response.status,
    { uncertain, ...details },
    retryAfterMs,
  );
}

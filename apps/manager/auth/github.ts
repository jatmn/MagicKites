import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import type { GitHubGrants, GrantSummary } from "./grants.ts";

const transactionCookies = [
  "__Host-bk-bunny-oauth-0",
  "__Host-bk-bunny-oauth-1",
  "__Host-bk-bunny-oauth-2",
  "__Host-bk-bunny-oauth-3",
];
const sessionCookie = "__Host-bk-bunny-session";
const transactionSeconds = 5 * 60;
const defaultIdleSeconds = 7 * 24 * 60 * 60;
const defaultMaxSeconds = 30 * 24 * 60 * 60;
const touchThrottleMs = 60 * 60 * 1_000;
const sessionStoreTimeoutMs = 5_000;
const defaultSessionCacheTtlMs = 5_000;
const maxSessionCacheEntries = 512;
const defaultOAuthCallbackTimeoutMs = 12_000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const transactionCookiePattern = /^[A-Za-z0-9_-]{39,1024}$/;
const oauthCodePattern = /^[\x21-\x7e]{1,512}$/;
const accessTokenPattern = /^[\x21-\x7e]{1,2048}$/;
const text = new TextEncoder();
const textDecoder = new TextDecoder();
const authorizeUrl = "https://github.com/login/oauth/authorize";
const tokenUrl = "https://github.com/login/oauth/access_token";
const userUrl = "https://api.github.com/user";

export interface SessionRecord {
  tokenHash: string;
  githubUserId: number;
  login: string;
  csrfVerifier: string;
  /** Unix epoch milliseconds. */
  expiresAt: number;
  /** Unix epoch milliseconds. */
  absoluteExpiresAt: number;
  revokedAt: number | null;
  accessRevision?: number;
}

/** Durable stores must reclaim expired records, including revoked records, as sessions are added. */
export interface SessionStore {
  create(record: SessionRecord, signal?: AbortSignal): Promise<void>;
  find(tokenHash: string, signal?: AbortSignal): Promise<SessionRecord | null>;
  touch(
    tokenHash: string,
    expiresAt: number,
    signal?: AbortSignal,
  ): Promise<void>;
  revoke(
    tokenHash: string,
    revokedAt: number,
    signal?: AbortSignal,
  ): Promise<void>;
}

interface GitHubAuthOptions {
  publicUrl: string;
  clientId: string;
  clientSecret: string;
  /** SESSION_KEY, a base64url-encoded random 32-byte key. */
  sessionKey: string;
  grants: GitHubGrants;
  sessions: SessionStore;
  access?: {
    signIn(
      record: SessionRecord,
      inviteHash: string | undefined,
      signal: AbortSignal,
    ): Promise<GrantSummary | null>;
    resolve(accountId: number, revision: number): Promise<GrantSummary | null>;
  };
  idleSeconds?: number;
  maxSeconds?: number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  sessionStoreTimeoutMs?: number;
  /** Short-lived in-memory cache TTL for valid session lookups. Defaults to 5_000ms. */
  sessionCacheTtlMs?: number;
  /** Overall deadline for the GitHub OAuth callback. Defaults to 12_000ms. */
  oauthCallbackTimeoutMs?: number;
  /** Structured event logger (names, counts, timings only; never secrets). */
  log?: (event: string, detail?: Record<string, string | number>) => void;
  /** Invoked after a sign-in session is created (e.g. to warm the fleet observation cache). */
  onSignIn?: (
    identity: { githubUserId: number; login: string },
    grant: GrantSummary,
  ) => void;
}

interface Transaction {
  inviteHash?: string;
  state: string;
  verifier: string;
  expiresAt: number;
}

export interface AuthenticatedPrincipal {
  githubUserId: number;
  login: string;
  role: GrantSummary["role"];
  grant?: GrantSummary;
}

function originFrom(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid PUBLIC_URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid PUBLIC_URL");
  }
  return url;
}

function encode(value: ArrayBuffer | Uint8Array): string {
  return Buffer.from(
    value instanceof ArrayBuffer ? new Uint8Array(value) : value,
  ).toString("base64url");
}

function randomToken(): string {
  return encode(crypto.getRandomValues(new Uint8Array(32)));
}

function digest(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("base64url");
}

function csrfFor(sessionToken: string): string {
  return digest(`csrf-token:${sessionToken}`);
}

function equalToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookiesFor(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  const prefix = `${name}=`;
  let found: string | null = null;
  let start = 0;
  while (start < header.length) {
    let end = header.indexOf(";", start);
    if (end === -1) end = header.length;
    const entry = header.slice(start, end).trim();
    if (entry.startsWith(prefix)) {
      if (found !== null) return null;
      found = entry.slice(prefix.length);
    }
    start = end + 1;
  }
  return found;
}

function readSessionToken(request: Request): string | null {
  const token = readCookie(request, sessionCookie);
  return token && tokenPattern.test(token) ? token : null;
}

function noStoreHeaders(): Headers {
  return new Headers({
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  });
}

function fail(
  status: number,
  error: string,
  headers = noStoreHeaders(),
): Response {
  return Response.json({ error }, { status, headers });
}

function redirect(location: string, headers: Headers): Response {
  headers.set("Location", location);
  return new Response(null, { status: 302, headers });
}

async function providerJson(
  response: Response,
): Promise<Record<string, unknown>> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error("GitHub request failed");
  }
  const data: unknown = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Invalid GitHub response");
  return data as Record<string, unknown>;
}

function callbackTimeoutHtml(): string {
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    "<title>Sign-in timed out · MagicKites</title></head>",
    '<body><main><h1>Sign-in timed out</h1><p>GitHub sign-in did not complete in time. Please try again.</p><p><a href="/auth/github/start">Try signing in again</a> · <a href="/">Return to dashboard</a></p></main></body></html>',
  ].join("");
}

function formatTiming(ms: number): string {
  return Math.max(0, Math.round(ms * 10) / 10).toFixed(1);
}

async function withStoreDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs = sessionStoreTimeoutMs,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted)
    throw parentSignal.reason ?? new Error("Operation aborted");
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const onParentAbort = () => {
    const error = parentSignal?.reason ?? new Error("Operation timed out");
    deadline.reject(error);
    controller.abort(error);
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    const error = new Error("Session store operation timed out");
    deadline.reject(error);
    controller.abort(error);
  }, timeoutMs);
  try {
    return await Promise.race([operation(controller.signal), deadline.promise]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

interface SessionCacheState {
  readonly entries: Map<string, { record: SessionRecord; cachedUntil: number }>;
  readonly inFlight: Map<string, Promise<SessionRecord | null>>;
  epoch: number;
}

const sessionCaches = new WeakMap<SessionStore, SessionCacheState>();

function cacheForStore(store: SessionStore): SessionCacheState {
  let state = sessionCaches.get(store);
  if (!state) {
    state = { entries: new Map(), inFlight: new Map(), epoch: 0 };
    sessionCaches.set(store, state);
  }
  return state;
}

export class GitHubAuth {
  readonly #origin: URL;
  readonly #originPrefix: string;
  readonly #callbackUrl: string;
  readonly #callbackUrlBytes: Uint8Array<ArrayBuffer>;
  readonly #key: Promise<CryptoKey>;
  readonly #config: Pick<
    GitHubAuthOptions,
    "clientId" | "clientSecret" | "grants" | "sessions" | "access"
  >;
  readonly #fetch: NonNullable<GitHubAuthOptions["fetch"]>;
  readonly #now: () => number;
  readonly #storeTimeoutMs: number;
  readonly #idleMs: number;
  readonly #maxMs: number;
  readonly #touchThrottleMs: number;
  readonly #sessionCacheTtlMs: number;
  readonly #oauthCallbackTimeoutMs: number;
  readonly #log: GitHubAuthOptions["log"];
  readonly #onSignIn: GitHubAuthOptions["onSignIn"];
  readonly #cache: SessionCacheState;
  #nextTransactionSlot = 0;

  constructor({
    publicUrl,
    sessionKey,
    fetch = globalThis.fetch,
    now = Date.now,
    sessionStoreTimeoutMs: storeTimeoutMs = sessionStoreTimeoutMs,
    idleSeconds = defaultIdleSeconds,
    maxSeconds = defaultMaxSeconds,
    sessionCacheTtlMs = defaultSessionCacheTtlMs,
    oauthCallbackTimeoutMs = defaultOAuthCallbackTimeoutMs,
    log,
    onSignIn,
    clientId,
    clientSecret,
    grants,
    sessions,
    access,
  }: GitHubAuthOptions) {
    this.#origin = originFrom(publicUrl);
    this.#originPrefix = `${this.#origin.origin}/`;
    this.#callbackUrl = new URL("/auth/github/callback", this.#origin).href;
    this.#callbackUrlBytes = text.encode(this.#callbackUrl);
    if (!tokenPattern.test(sessionKey)) throw new Error("Invalid SESSION_KEY");
    const key = Uint8Array.from(Buffer.from(sessionKey, "base64url"));
    if (key.byteLength !== 32 || encode(key) !== sessionKey)
      throw new Error("Invalid SESSION_KEY");
    if (!clientId.trim() || !clientSecret.trim())
      throw new Error("Missing GitHub OAuth credentials");
    if (
      !Number.isSafeInteger(idleSeconds) ||
      idleSeconds < 1 ||
      !Number.isSafeInteger(idleSeconds * 1000)
    ) {
      throw new RangeError("Invalid SESSION_IDLE_TIMEOUT_SECONDS");
    }
    if (
      !Number.isSafeInteger(maxSeconds) ||
      maxSeconds < idleSeconds ||
      !Number.isSafeInteger(maxSeconds * 1000)
    ) {
      throw new RangeError("Invalid SESSION_MAX_LIFETIME_SECONDS");
    }
    this.#key = crypto.subtle.importKey("raw", key, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    this.#config = {
      clientId,
      clientSecret,
      grants,
      sessions,
      ...(access !== undefined ? { access } : {}),
    };
    this.#fetch = fetch;
    this.#now = now;
    this.#storeTimeoutMs = storeTimeoutMs;
    this.#idleMs = idleSeconds * 1000;
    this.#maxMs = maxSeconds * 1000;
    this.#touchThrottleMs = Math.min(
      touchThrottleMs,
      Math.floor(this.#idleMs / 2),
    );
    // A managed session lookup reads the current policy revision and revocation together.
    this.#sessionCacheTtlMs = access ? 0 : sessionCacheTtlMs;
    this.#oauthCallbackTimeoutMs = oauthCallbackTimeoutMs;
    this.#log = log;
    this.#onSignIn = onSignIn;
    this.#cache = cacheForStore(sessions);
  }

  /** The exact redirect URI used for both OAuth steps. */
  get callbackUrl(): string {
    return this.#callbackUrl;
  }

  /** Evict a token hash from the short-lived in-memory lookup cache immediately. */
  invalidateSession(tokenHash: string): void {
    this.#cache.epoch++;
    this.#cache.entries.delete(tokenHash);
    this.#cache.inFlight.delete(tokenHash);
  }

  #isCanonicalHost(request: Request): boolean {
    const host = request.headers.get("Host");
    return host === null || host.toLowerCase() === this.#origin.host;
  }

  #isCanonical(request: Request): boolean {
    if (!this.#isCanonicalHost(request)) return false;
    return (
      request.url.startsWith(this.#originPrefix) ||
      new URL(request.url).origin === this.#origin.origin
    );
  }

  async handle(
    request: Request,
    limitLogoutRead?: () => number,
  ): Promise<Response> {
    if (!this.#isCanonicalHost(request)) return fail(400, "invalid-host");
    const url = new URL(request.url);
    if (url.origin !== this.#origin.origin) return fail(400, "invalid-host");

    try {
      // Session reads and browser mutations share the same canonical origin.
      switch (url.pathname) {
        case "/auth/github/start":
          if (url.searchParams.has("invite"))
            return fail(400, "invalid-invite");
          if (request.method === "GET") return await this.#start(request);
          if (request.method === "POST") {
            if (request.headers.get("Origin") !== this.#origin.origin)
              return fail(403, "invalid-origin");
            if (
              request.headers.get("Content-Type")?.split(";")[0]?.trim() !==
              "text/plain"
            )
              return fail(415, "invalid-invite");
            const invite = await request.text();
            if (!tokenPattern.test(invite)) return fail(400, "invalid-invite");
            return await this.#start(request, digest(invite));
          }
          break;
        case "/auth/github/callback":
          if (request.method === "GET")
            return await this.#callback(request, url);
          break;
        case "/v1/session":
          if (request.method === "GET") return await this.#session(request);
          break;
        case "/auth/logout":
          if (request.method === "POST")
            return await this.#logout(request, limitLogoutRead);
          break;
        default:
          return fail(404, "not-found");
      }
    } catch {
      return fail(503, "authentication-unavailable");
    }
    return fail(405, "method-not-allowed");
  }

  /**
   * Resolve current grants, with Origin and CSRF checks for unsafe methods.
   * Missing, expired or revoked credentials return null. A session store
   * failure rejects, so callers can answer 503 instead of signing the viewer out.
   */
  async readPrincipal(
    request: Request,
  ): Promise<AuthenticatedPrincipal | null> {
    if (!this.#isCanonical(request)) return null;
    const safeMethod = request.method === "GET" || request.method === "HEAD";
    const csrf = safeMethod ? null : this.#csrfHeader(request);
    if (!safeMethod && csrf === null) return null;
    const session = await this.#readSession(readSessionToken(request));
    if (
      !session ||
      (csrf !== null && !equalToken(digest(csrf), session.record.csrfVerifier))
    ) {
      return null;
    }
    const { githubUserId, login } = session.record;
    const grant = await this.#currentGrant(session.record);
    if (!grant) return null;
    await this.#touchSession(session.record, session.now);
    return {
      githubUserId,
      login,
      role: grant.role,
      ...(this.#config.access ? { grant } : {}),
    };
  }

  #currentGrant(record: SessionRecord) {
    return this.#config.access
      ? this.#config.access.resolve(
          record.githubUserId,
          record.accessRevision ?? 0,
        )
      : this.#config.grants.summarize(record.githubUserId);
  }

  #csrfHeader(request: Request): string | null {
    const csrf = request.headers.get("X-CSRF-Token");
    return csrf &&
      tokenPattern.test(csrf) &&
      request.headers.get("Origin") === this.#origin.origin
      ? csrf
      : null;
  }

  async #start(request: Request, inviteHash?: string): Promise<Response> {
    const cookieNames = new Set(
      (request.headers.get("Cookie") ?? "")
        .split(";")
        .map((cookie) => cookie.trim().split("=", 1)[0]),
    );
    const offset = transactionCookies.findIndex((_, step) => {
      const index =
        (this.#nextTransactionSlot + step) % transactionCookies.length;
      return !cookieNames.has(transactionCookies[index]!);
    });
    if (offset === -1) return fail(429, "too-many-oauth-transactions");
    const index =
      (this.#nextTransactionSlot + offset) % transactionCookies.length;
    // Rotate before the first await so back-to-back starts can use different slots.
    this.#nextTransactionSlot = (index + 1) % transactionCookies.length;

    const transaction: Transaction = {
      ...(inviteHash !== undefined ? { inviteHash } : {}),
      state: `${index}${randomToken().slice(1)}`,
      verifier: randomToken(),
      expiresAt: this.#now() + transactionSeconds * 1000,
    };
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: this.#callbackUrlBytes },
      await this.#key,
      text.encode(JSON.stringify(transaction)),
    );
    const cookieValue = Buffer.concat([iv, new Uint8Array(sealed)]).toString(
      "base64url",
    );

    const url = new URL(authorizeUrl);
    url.search = new URLSearchParams({
      client_id: this.#config.clientId,
      redirect_uri: this.#callbackUrl,
      state: transaction.state,
      code_challenge: digest(transaction.verifier),
      code_challenge_method: "S256",
    }).toString();

    const headers = noStoreHeaders();
    headers.append(
      "Set-Cookie",
      cookiesFor(transactionCookies[index]!, cookieValue, transactionSeconds),
    );
    // The dashboard navigates after the same-origin POST. Never forward its body to GitHub.
    if (inviteHash) return Response.json({ location: url.href }, { headers });
    return redirect(url.href, headers);
  }

  async #openTransaction(value: string): Promise<Transaction | null> {
    if (!transactionCookiePattern.test(value)) return null;
    const bytes = Uint8Array.from(Buffer.from(value, "base64url"));
    if (encode(bytes) !== value) return null;
    try {
      const opened = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: this.#callbackUrlBytes,
        },
        await this.#key,
        bytes.slice(12),
      );
      const parsed = JSON.parse(
        textDecoder.decode(opened),
      ) as Partial<Transaction> | null;
      if (
        !parsed ||
        typeof parsed.state !== "string" ||
        !tokenPattern.test(parsed.state) ||
        typeof parsed.verifier !== "string" ||
        !tokenPattern.test(parsed.verifier) ||
        typeof parsed.expiresAt !== "number" ||
        !Number.isSafeInteger(parsed.expiresAt) ||
        parsed.expiresAt <= this.#now()
      )
        return null;

      return {
        ...(parsed.inviteHash !== undefined
          ? { inviteHash: parsed.inviteHash }
          : {}),
        state: parsed.state,
        verifier: parsed.verifier,
        expiresAt: parsed.expiresAt,
      };
    } catch {
      return null;
    }
  }

  async #callback(request: Request, url: URL): Promise<Response> {
    const startedAt = performance.now();
    const headers = noStoreHeaders();
    const params = url.searchParams;
    const state = params.get("state");
    if (
      !state ||
      !tokenPattern.test(state) ||
      params.getAll("state").length !== 1
    ) {
      return fail(400, "invalid-oauth-transaction", headers);
    }

    const cookieName = transactionCookies[Number(state[0])];
    if (!cookieName) return fail(400, "invalid-oauth-transaction", headers);
    const cookie = readCookie(request, cookieName);
    if (!cookie) return fail(400, "invalid-oauth-transaction", headers);
    const transaction = await this.#openTransaction(cookie);
    if (!transaction || !equalToken(transaction.state, state)) {
      return fail(400, "invalid-oauth-transaction", headers);
    }

    // Let the browser expire the slot. A late deletion could clear a newer transaction.
    const code = params.get("code");
    if (
      !code ||
      !oauthCodePattern.test(code) ||
      params.getAll("code").length !== 1 ||
      params.has("error")
    ) {
      return fail(400, "invalid-oauth-transaction", headers);
    }

    let tokenExchangeMs = 0;
    let userLookupMs = 0;
    let sessionWriteMs = 0;
    const deadlineController = new AbortController();
    let timedOut = false;
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      deadlineController.abort(new Error("OAuth callback timed out"));
    }, this.#oauthCallbackTimeoutMs);
    const logSignIn = (outcome: string) => {
      this.#log?.("oauth-sign-in", {
        outcome,
        tokenExchangeMs: Math.round(tokenExchangeMs),
        userLookupMs: Math.round(userLookupMs),
        sessionWriteMs: Math.round(sessionWriteMs),
        totalMs: Math.round(performance.now() - startedAt),
      });
    };
    const timeoutResponse = () => {
      if (request.headers.get("Accept")?.includes("text/html")) {
        const htmlHeaders = noStoreHeaders();
        htmlHeaders.set("Content-Type", "text/html; charset=utf-8");
        return new Response(callbackTimeoutHtml(), {
          status: 504,
          headers: htmlHeaders,
        });
      }
      return fail(504, "authentication-timeout", headers);
    };

    try {
      let identity: { id: number; login: string };
      try {
        const result = await this.#lookupIdentity(
          code,
          transaction.verifier,
          deadlineController.signal,
        );
        identity = result.identity;
        tokenExchangeMs = result.tokenExchangeMs;
        userLookupMs = result.userLookupMs;
      } catch {
        if (timedOut) {
          logSignIn("timeout");
          return timeoutResponse();
        }
        logSignIn("github-failed");
        return fail(502, "github-authentication-failed", headers);
      }

      const writeStart = performance.now();
      try {
        const sessionToken = randomToken();
        const now = this.#now();
        const expiresAt = now + this.#idleMs;
        const absoluteExpiresAt = now + this.#maxMs;
        const record: SessionRecord = {
          tokenHash: digest(sessionToken),
          githubUserId: identity.id,
          login: identity.login,
          csrfVerifier: digest(csrfFor(sessionToken)),
          expiresAt,
          absoluteExpiresAt,
          revokedAt: null,
        };
        const grant = await withStoreDeadline(
          async (signal) => {
            if (this.#config.access)
              return this.#config.access.signIn(
                record,
                transaction.inviteHash,
                signal,
              );
            const configured = this.#config.grants.summarize(identity.id);
            if (configured) await this.#config.sessions.create(record, signal);
            return configured;
          },
          this.#storeTimeoutMs,
          deadlineController.signal,
        );
        sessionWriteMs = performance.now() - writeStart;
        if (!grant) {
          logSignIn("access-denied");
          if (!request.headers.get("Accept")?.includes("text/html"))
            return fail(403, "access-denied", headers);
          headers.set("Content-Type", "text/html; charset=utf-8");
          return new Response(
            `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
            <title>No access · MagicKites</title><main><h1>No access</h1><p>Your GitHub account has no access to this installation.
            Contact an installation administrator for access, then <a href="/auth/github/start">sign in again</a>.</p></main></html>`,
            { status: 403, headers },
          );
        }
        logSignIn("ok");
        this.#onSignIn?.(
          { githubUserId: identity.id, login: identity.login },
          grant,
        );
        const maxAge = Math.max(
          0,
          Math.floor((Math.min(expiresAt, absoluteExpiresAt) - now) / 1000),
        );
        headers.append(
          "Set-Cookie",
          cookiesFor(sessionCookie, sessionToken, maxAge),
        );
        return redirect("/", headers);
      } catch {
        sessionWriteMs = performance.now() - writeStart;
        if (timedOut) {
          logSignIn("timeout");
          return timeoutResponse();
        }
        logSignIn("store-failed");
        return fail(503, "authentication-unavailable", headers);
      }
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  async #lookupIdentity(
    code: string,
    verifier: string,
    callbackSignal: AbortSignal,
  ): Promise<{
    identity: { id: number; login: string };
    tokenExchangeMs: number;
    userLookupMs: number;
  }> {
    const tokenStart = performance.now();
    const tokenResponse = await providerJson(
      await this.#fetch(tokenUrl, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([callbackSignal, AbortSignal.timeout(5000)]),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: this.#config.clientId,
          client_secret: this.#config.clientSecret,
          redirect_uri: this.#callbackUrl,
          code,
          code_verifier: verifier,
        }),
      }),
    );
    const tokenExchangeMs = performance.now() - tokenStart;
    const token = tokenResponse.access_token;
    if (
      typeof token !== "string" ||
      !accessTokenPattern.test(token) ||
      tokenResponse.token_type !== "bearer"
    ) {
      throw new Error("Invalid GitHub OAuth response");
    }
    // A reused OAuth app can receive scopes from an earlier authorization.
    if (tokenResponse.scope !== undefined && tokenResponse.scope !== "") {
      throw new Error("GitHub OAuth token has unexpected scopes");
    }

    const userStart = performance.now();
    const { id, login } = await providerJson(
      await this.#fetch(userUrl, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([callbackSignal, AbortSignal.timeout(5000)]),
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "buildkite-magic-containers",
          "X-GitHub-Api-Version": "2026-03-10",
        },
      }),
    );
    const userLookupMs = performance.now() - userStart;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id < 1 ||
      typeof login !== "string" ||
      !login ||
      login.length > 128
    ) {
      throw new Error("Invalid GitHub identity");
    }
    return { identity: { id, login }, tokenExchangeMs, userLookupMs };
  }

  #cacheSession(key: string, record: SessionRecord, now: number): void {
    if (this.#sessionCacheTtlMs <= 0) return;
    const effectiveExpiry = Math.min(
      record.expiresAt,
      record.absoluteExpiresAt,
    );
    const cachedUntil = Math.min(
      now + this.#sessionCacheTtlMs,
      effectiveExpiry,
    );
    if (cachedUntil <= now) return;
    const { entries } = this.#cache;
    entries.delete(key);
    if (entries.size >= maxSessionCacheEntries) {
      for (const [entryKey, entry] of entries) {
        if (
          entry.cachedUntil <= now ||
          entry.record.expiresAt <= now ||
          entry.record.absoluteExpiresAt <= now
        ) {
          entries.delete(entryKey);
        }
      }
      if (entries.size >= maxSessionCacheEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    }
    entries.set(key, { record, cachedUntil });
  }

  async #readSession(token: string | null): Promise<{
    record: SessionRecord;
    token: string;
    now: number;
    source: "cache" | "store";
  } | null> {
    if (!token) return null;
    const key = digest(token);
    const now = this.#now();
    const { entries, inFlight } = this.#cache;
    const cached = this.#config.access ? undefined : entries.get(key);
    if (cached) {
      if (
        cached.cachedUntil > now &&
        cached.record.revokedAt === null &&
        cached.record.expiresAt > now &&
        cached.record.absoluteExpiresAt > now
      ) {
        return { record: cached.record, token, now, source: "cache" };
      }
      entries.delete(key);
    }

    // A managed request must observe changes committed since an earlier lookup started.
    let lookup = this.#config.access ? undefined : inFlight.get(key);
    if (!lookup) {
      const epoch = this.#cache.epoch;
      lookup = withStoreDeadline(
        (signal) => this.#config.sessions.find(key, signal),
        this.#storeTimeoutMs,
      )
        .then((record) => {
          const checkNow = this.#now();
          if (
            record &&
            record.tokenHash === key &&
            record.revokedAt === null &&
            Number.isSafeInteger(record.expiresAt) &&
            record.expiresAt > checkNow &&
            Number.isSafeInteger(record.absoluteExpiresAt) &&
            record.absoluteExpiresAt > checkNow &&
            epoch === this.#cache.epoch
          ) {
            this.#cacheSession(key, record, checkNow);
          }
          return record;
        })
        .finally(() => {
          if (inFlight.get(key) === lookup) inFlight.delete(key);
        });
      if (!this.#config.access) inFlight.set(key, lookup);
    }
    const record = await lookup;
    const postNow = this.#now();
    if (
      !record ||
      record.tokenHash !== key ||
      record.revokedAt !== null ||
      !Number.isSafeInteger(record.expiresAt) ||
      record.expiresAt <= postNow ||
      !Number.isSafeInteger(record.absoluteExpiresAt) ||
      record.absoluteExpiresAt <= postNow
    )
      return null;

    return { record, token, now: postNow, source: "store" };
  }

  async #touchSession(record: SessionRecord, now: number): Promise<number> {
    const unclampedExpiresAt = now + this.#idleMs;
    const targetExpiresAt = Math.min(
      unclampedExpiresAt,
      record.absoluteExpiresAt,
    );
    if (
      targetExpiresAt > record.expiresAt &&
      unclampedExpiresAt - record.expiresAt > this.#touchThrottleMs
    ) {
      const epoch = this.#cache.epoch;
      await withStoreDeadline(
        (signal) =>
          this.#config.sessions.touch(
            record.tokenHash,
            targetExpiresAt,
            signal,
          ),
        this.#storeTimeoutMs,
      );
      if (
        epoch === this.#cache.epoch &&
        this.#cache.entries.has(record.tokenHash)
      ) {
        this.#cacheSession(
          record.tokenHash,
          { ...record, expiresAt: targetExpiresAt },
          now,
        );
      }
      return targetExpiresAt;
    }
    return Math.min(record.expiresAt, record.absoluteExpiresAt);
  }

  async #session(request: Request): Promise<Response> {
    const startedAt = performance.now();
    const session = await this.#readSession(readSessionToken(request));
    const lookupMs = performance.now() - startedAt;
    const headers = noStoreHeaders();
    const setTiming = () => {
      headers.set(
        "Server-Timing",
        `session;dur=${formatTiming(lookupMs)};desc="${session?.source ?? "miss"}", total;dur=${formatTiming(performance.now() - startedAt)}`,
      );
    };
    if (!session) {
      setTiming();
      return fail(401, "authentication-required", headers);
    }
    const { githubUserId, login } = session.record;
    const grant = await this.#currentGrant(session.record);
    if (!grant) {
      setTiming();
      return fail(401, "authentication-required", headers);
    }

    const expiresAt = await this.#touchSession(session.record, session.now);
    const maxAge = Math.max(0, Math.floor((expiresAt - session.now) / 1000));
    headers.append(
      "Set-Cookie",
      cookiesFor(sessionCookie, session.token, maxAge),
    );
    setTiming();
    return Response.json(
      {
        githubUserId,
        login,
        expiresAt,
        ...grant,
        csrfToken: csrfFor(session.token),
      },
      { headers },
    );
  }

  async #logout(request: Request, limitRead?: () => number): Promise<Response> {
    const csrf = this.#csrfHeader(request);
    if (!csrf) return fail(403, "invalid-csrf");
    const token = readSessionToken(request);
    if (!token) return fail(401, "authentication-required");

    // Reserve a lookup after the cheap checks and before entering the store.
    const wait = limitRead?.() ?? 0;
    if (wait) {
      const headers = noStoreHeaders();
      headers.set("Retry-After", String(wait));
      return fail(429, "rate-limited", headers);
    }
    const session = await this.#readSession(token);
    if (!session) return fail(401, "authentication-required");
    if (!equalToken(digest(csrf), session.record.csrfVerifier))
      return fail(403, "invalid-csrf");

    this.invalidateSession(session.record.tokenHash);
    await withStoreDeadline(
      (signal) =>
        this.#config.sessions.revoke(
          session.record.tokenHash,
          this.#now(),
          signal,
        ),
      this.#storeTimeoutMs,
    );
    this.invalidateSession(session.record.tokenHash);
    const headers = noStoreHeaders();
    headers.append("Set-Cookie", cookiesFor(sessionCookie, "", 0));
    return new Response(null, { status: 204, headers });
  }
}

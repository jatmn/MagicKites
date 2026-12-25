import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { GitHubAuth, type SessionRecord, type SessionStore } from "./github.ts";
import { GitHubGrants } from "./grants.ts";

const publicUrl = "https://ci-admin.example.org";
const tokenUrl = "https://github.com/login/oauth/access_token";
const userUrl = "https://api.github.com/user";
const sessionKey = Buffer.alloc(32, 7).toString("base64url");
const otherKey = Buffer.alloc(32, 4).toString("base64url");
const now = 1_800_000_000_000;
const defaultIdleSeconds = 604_800;
const defaultMaxSeconds = 2_592_000;
const tokenFixture = "github-fixture-token";
const clientSecret = "oauth-fixture-secret";

function fixture(githubId = 101, scope = "") {
  const records = new Map<string, SessionRecord>();
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const lookups: string[] = [];
  const touches: Array<{ tokenHash: string; expiresAt: number }> = [];
  const store: SessionStore = {
    async create(record) {
      records.set(record.tokenHash, { ...record });
    },
    async find(key) {
      lookups.push(key);
      return records.get(key) ?? null;
    },
    async touch(key, expiresAt) {
      touches.push({ tokenHash: key, expiresAt });
      const record = records.get(key);
      if (record && record.revokedAt === null) {
        records.set(key, { ...record, expiresAt });
      }
    },
    async revoke(key, revokedAt) {
      const record = records.get(key);
      if (!record) throw new Error("Fixture session missing");
      records.set(key, { ...record, revokedAt });
    },
  };
  const fetch = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    if (url === tokenUrl) {
      return Response.json({
        access_token: tokenFixture,
        token_type: "bearer",
        scope,
      });
    }
    if (url === userUrl) {
      return Response.json({
        id: githubId,
        login: "renamed-account",
        email: "ignore-this",
      });
    }
    throw new Error("Unexpected fixture endpoint");
  };
  const options = {
    publicUrl,
    clientId: "oauth-fixture-id",
    clientSecret,
    sessionKey,
    grants: new GitHubGrants("101:manager:linux"),
    sessions: store,
    fetch,
    now: () => now,
  };
  return {
    options,
    records,
    requests,
    lookups,
    touches,
    auth: new GitHubAuth(options),
  };
}

function request(path: string, init?: RequestInit) {
  return new Request(new URL(path, publicUrl), init);
}

const withSession = (path: string, session: string) =>
  request(path, { headers: { Cookie: session } });
const readSession = (session: string) => withSession("/v1/session", session);
const readPools = (session: string) => withSession("/v1/pools", session);

async function readCsrf(auth: GitHubAuth, session: string) {
  const response = await auth.handle(readSession(session));
  return ((await response.json()) as { csrfToken: string }).csrfToken;
}

/** An unsafe request, same-origin unless `origin` says otherwise. */
const unsafe = (
  path: string,
  session: string,
  csrf?: string,
  origin: string | undefined = publicUrl,
) =>
  request(path, {
    method: "POST",
    headers: {
      Cookie: session,
      ...(origin ? { Origin: origin } : {}),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    },
  });
const logout = (session: string, csrf?: string, origin?: string) =>
  unsafe("/auth/logout", session, csrf, origin);

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
const manager = {
  githubUserId: 101,
  login: "renamed-account",
  role: "manager",
} as const;

function cookie(response: Response, name = "__Host-bk-bunny-session"): string {
  return response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))!;
}

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: "authentication-unavailable",
  });
  expect(cookie(response)).toBeUndefined();
}

function expectUncached(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.getSetCookie()).toEqual([]);
}

async function start(auth: GitHubAuth, cookieHeader = "") {
  const response = await auth.handle(
    request("/auth/github/start?returnTo=https://elsewhere.invalid/", {
      headers: { Cookie: cookieHeader },
    }),
  );
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location")!);
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(1);
  const rawCookie = cookies[0]!;
  const transaction = rawCookie.split(";")[0]!;
  return {
    response,
    location,
    state: location.searchParams.get("state")!,
    transaction,
    cookieName: transaction.split("=")[0]!,
    rawCookie,
  };
}

function callback(state: string, transaction: string, extraParams = "") {
  return request(
    `/auth/github/callback?state=${state}&code=fixture-code${extraParams}`,
    {
      headers: { Cookie: transaction },
    },
  );
}

async function completeSignIn(auth: GitHubAuth, extraParams?: string) {
  const flow = await start(auth);
  const response = await auth.handle(
    callback(flow.state, flow.transaction, extraParams),
  );
  return { ...flow, response };
}

async function signIn(auth: GitHubAuth) {
  const { response, ...flow } = await completeSignIn(
    auth,
    "&returnTo=https://elsewhere.invalid/",
  );
  const rawCookie = cookie(response);
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe("/");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.getSetCookie()).toEqual([rawCookie]);
  return { ...flow, rawCookie, session: rawCookie.split(";")[0]! };
}

function assertCookieSecurity(header: string) {
  expect(header).toContain("; Path=/;");
  expect(header).toContain("; Secure; HttpOnly; SameSite=Lax");
  expect(header).not.toContain("Domain=");
}

test("starts OAuth with random PKCE state and a sealed, host-only cookie", async () => {
  const { auth, requests } = fixture();
  const first = await start(auth);
  const second = await start(auth);
  expect(first.response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(first.location.origin + first.location.pathname).toBe(
    "https://github.com/login/oauth/authorize",
  );
  expect(first.location.searchParams.get("client_id")).toBe("oauth-fixture-id");
  expect(first.location.searchParams.get("redirect_uri")).toBe(
    publicUrl + "/auth/github/callback",
  );
  expect(first.location.searchParams.get("code_challenge_method")).toBe("S256");
  expect(first.location.searchParams.has("scope")).toBe(false);
  expect(first.state).not.toBe(second.state);
  expect(first.cookieName).toStartWith("__Host-");
  expect(first.transaction.slice(first.cookieName.length + 1)).not.toContain(
    first.state,
  );
  expect(first.transaction).not.toBe(second.transaction);
  expect(first.rawCookie).toContain("Max-Age=300");
  assertCookieSecurity(first.rawCookie);
  expect(requests).toEqual([]);
});

test("rejects wrong canonical hosts and unsupported routes before exchange or session lookup", async () => {
  const { auth, requests, lookups } = fixture();
  const { session } = await signIn(auth);
  requests.length = 0;
  const headers = { Cookie: session };
  const invalid = [
    [request("https://default.bunny.invalid/auth/github/start"), 400],
    [request("http://ci-admin.example.org/auth/github/start"), 400],
    [
      request("/auth/github/start", { headers: { Host: "other.example.org" } }),
      400,
    ],
    [request("https://default.bunny.invalid/v1/session", { headers }), 400],
    [
      request("/v1/session", {
        headers: { ...headers, Host: "other.example.org" },
      }),
      400,
    ],
    [request("/v1/session", { method: "POST", headers }), 405],
    [request("/auth/github/callback", { method: "POST" }), 405],
    [request("/auth/logout", { headers }), 405],
    [request("/v1/pools", { headers }), 404],
    [
      request("/v1/session", {
        headers: { Authorization: "Bearer arbitrary" },
      }),
      401,
    ],
  ] as const;
  for (const [incoming, status] of invalid) {
    const response = await auth.handle(incoming);
    expect(response.status).toBe(status);
    expectUncached(response);
  }
  expect(
    await auth.readPrincipal(
      request("https://default.bunny.invalid/v1/pools", { headers }),
    ),
  ).toBeNull();
  expect(requests).toEqual([]);
  expect(lookups).toEqual([]);
});

test("rejects mismatched, altered, duplicated and expired OAuth transactions before GitHub calls", async () => {
  const { auth, requests, options } = fixture();
  const { transaction, state, cookieName } = await start(auth);
  const offset = cookieName.length + 8;
  const character = transaction.charAt(offset);
  const tampered =
    transaction.slice(0, offset) +
    (character === "A" ? "B" : "A") +
    transaction.slice(offset + 1);
  const expired = new GitHubAuth({ ...options, now: () => now + 300_000 });
  const differentKey = new GitHubAuth({ ...options, sessionKey: otherKey });
  const invalid = [
    [auth, callback("A".repeat(43), transaction)],
    [auth, callback(state, tampered)],
    [auth, callback(state, `${transaction}; ${transaction}`)],
    [auth, callback(state, transaction, `&state=${state}`)],
    [auth, callback(state, "")],
    [expired, callback(state, transaction)],
    [differentKey, callback(state, transaction)],
  ] as const;

  for (const [handler, incoming] of invalid) {
    const response = await handler.handle(incoming);
    expect(response.status).toBe(400);
    expectUncached(response);
  }
  expect(requests).toEqual([]);
});

test("two sign-ins in one browser can complete in either order", async () => {
  const { auth, requests } = fixture();
  for (const latestFirst of [false, true]) {
    const [older, latest] = await Promise.all([start(auth), start(auth)]);
    const cookieHeader = `${older.transaction}; ${latest.transaction}`;
    for (const attempt of latestFirst ? [latest, older] : [older, latest]) {
      const response = await auth.handle(callback(attempt.state, cookieHeader));
      expect(response.status).toBe(302);
      expect(response.headers.getSetCookie()).toEqual([cookie(response)]);
    }
  }
  expect(requests.map(({ url }) => url)).toEqual(
    Array.from({ length: 4 }, () => [tokenUrl, userUrl]).flat(),
  );
});

test("abandoned OAuth starts stay within the cookie budget and leave the session usable", async () => {
  const { auth, requests } = fixture();
  const { session, cookieName, transaction } = await signIn(auth);
  requests.length = 0;
  const pending = new Map([[cookieName, transaction]]);
  const cookieHeader = () => [session, ...pending.values()].join("; ");

  for (let index = 0; index < 3; index++) {
    const attempt = await start(auth, cookieHeader());
    pending.set(attempt.cookieName, attempt.transaction);
  }
  expect(pending.size).toBe(4);

  for (let index = 0; index < 10; index++) {
    const rejected = await auth.handle(
      withSession("/auth/github/start", cookieHeader()),
    );
    expect(rejected.status).toBe(429);
    expect(await rejected.json()).toEqual({
      error: "too-many-oauth-transactions",
    });
    expectUncached(rejected);
  }

  expect(Buffer.byteLength(cookieHeader())).toBeLessThan(1.2 * 1024);
  expect((await auth.handle(readSession(cookieHeader()))).status).toBe(200);
  expect(requests).toEqual([]);
});

test("a delayed callback response leaves a replacement OAuth transaction usable", async () => {
  const { options } = fixture();
  const exchangeStarted = Promise.withResolvers<void>();
  const releaseExchange = Promise.withResolvers<void>();
  let currentTime = now;
  let delayFirstExchange = true;
  const auth = new GitHubAuth({
    ...options,
    now: () => currentTime,
    async fetch(url, init) {
      if (url === tokenUrl && delayFirstExchange) {
        delayFirstExchange = false;
        exchangeStarted.resolve();
        await releaseExchange.promise;
      }
      return options.fetch(url, init);
    },
  });
  const first = await start(auth);
  const browser = new Map([[first.cookieName, first.transaction]]);
  const cookieHeader = () => [...browser.values()].join("; ");
  currentTime += 1_000;
  for (let index = 0; index < 3; index++) {
    const attempt = await start(auth, cookieHeader());
    browser.set(attempt.cookieName, attempt.transaction);
  }

  currentTime = now + 299_999;
  const inFlight = auth.handle(callback(first.state, cookieHeader()));
  try {
    await Promise.race([
      exchangeStarted.promise,
      inFlight.then(() => {
        throw new Error("Callback returned before the exchange started");
      }),
    ]);
    currentTime++;
    browser.delete(first.cookieName);
    const replacement = await start(auth, cookieHeader());
    expect(replacement.cookieName).toBe(first.cookieName);
    browser.set(replacement.cookieName, replacement.transaction);

    const stale = await auth.handle(callback(first.state, cookieHeader()));
    expect(stale.status).toBe(400);
    expect(stale.headers.getSetCookie()).toEqual([]);

    releaseExchange.resolve();
    const completed = await inFlight;
    expect(completed.status).toBe(302);
    const deletion = cookie(completed, first.cookieName);
    if (deletion?.includes("Max-Age=0")) browser.delete(first.cookieName);

    const response = await auth.handle(
      callback(replacement.state, cookieHeader()),
    );
    expect(response.status).toBe(302);
    expect(completed.headers.getSetCookie()).toEqual([cookie(completed)]);
  } finally {
    releaseExchange.resolve();
    await inFlight;
  }
});

test("rejects cancellation or an invalid code without writing an OAuth cookie", async () => {
  const { auth, requests } = fixture();
  const cancelled = await start(auth);
  const invalidCode = await start(auth);
  const incoming = [
    withSession(
      `/auth/github/callback?state=${cancelled.state}&error=access_denied`,
      cancelled.transaction,
    ),
    callback(invalidCode.state, invalidCode.transaction, "&code=other"),
  ];
  for (const attempt of incoming) {
    const response = await auth.handle(attempt);
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect(requests).toEqual([]);
});

test("exchanges the PKCE verifier once and stores only the hashed opaque session credentials", async () => {
  const { auth, records, requests } = fixture();
  const { session, location, rawCookie } = await signIn(auth);
  const rawSessionToken = session.split("=")[1]!;
  expect(rawCookie).toContain(`Max-Age=${defaultIdleSeconds}`);
  assertCookieSecurity(rawCookie);
  expect(
    requests.map(({ url, init }) => [url, init.method, init.redirect]),
  ).toEqual([
    [tokenUrl, "POST", "error"],
    [userUrl, "GET", "error"],
  ]);
  const body = new URLSearchParams(requests[0]!.init.body as URLSearchParams);
  const verifier = body.get("code_verifier")!;
  expect(body.get("client_secret")).toBe(clientSecret);
  expect(body.get("redirect_uri")).toBe(publicUrl + "/auth/github/callback");
  expect(body.get("code")).toBe("fixture-code");
  expect(sha256(verifier)).toBe(location.searchParams.get("code_challenge")!);
  expect(new Headers(requests[1]!.init.headers).get("Authorization")).toBe(
    `Bearer ${tokenFixture}`,
  );

  const key = sha256(rawSessionToken);
  const expectedCsrf = sha256(`csrf-token:${rawSessionToken}`);
  expect([...records.keys()]).toEqual([key]);
  expect(records.get(key)).toMatchObject({
    tokenHash: key,
    csrfVerifier: sha256(expectedCsrf),
    githubUserId: 101,
    login: "renamed-account",
    expiresAt: now + defaultIdleSeconds * 1000,
    absoluteExpiresAt: now + defaultMaxSeconds * 1000,
    revokedAt: null,
  });
  const signedIn = await auth.handle(readSession(session));
  expect(signedIn.status).toBe(200);
  expect(signedIn.headers.get("Cache-Control")).toBe("private, no-store");
  const refreshedCookie = cookie(signedIn);
  expect(refreshedCookie).toContain(`Max-Age=${defaultIdleSeconds}`);
  assertCookieSecurity(refreshedCookie);
  const payload = (await signedIn.json()) as { csrfToken: string };
  expect(payload).toMatchObject({
    ...manager,
    pools: ["linux"],
    csrfToken: expectedCsrf,
    capabilities: {
      pool: [
        "view-status",
        "view-usage",
        "view-policy",
        "edit-schedule",
        "edit-scaling-policy",
        "set-manual-override",
        "pause-agent",
        "resume-agent",
        "replace-runner",
        "retire-runner",
        "view-logs",
        "start-pool",
        "stop-pool",
        "set-operating-limit",
        "scale",
        "set-runner-name-pattern",
        "set-runner-resources",
        "approve-github-job",
      ],
      installation: [],
    },
  });
  const stored = JSON.stringify([...records.values()]);
  expect(stored).not.toContain(rawSessionToken);
  expect(stored).not.toContain(payload.csrfToken);
  expect(stored).not.toContain(tokenFixture);
  expect(stored).not.toContain("ignore-this");
  expect(JSON.stringify(payload)).not.toContain(key);
  expect(await auth.readPrincipal(readPools(session))).toEqual(manager);
});

test("denies an unenrolled numeric ID", async () => {
  const { auth, records } = fixture(102);
  const { response } = await completeSignIn(auth);
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(records.size).toBe(0);
});

test("provider and storage failures expose safe error responses", async () => {
  const { options } = fixture();
  const unavailableProvider = new GitHubAuth({
    ...options,
    fetch: async () =>
      new Response("private provider error and token", { status: 500 }),
  });
  const unavailableStore = new GitHubAuth({
    ...options,
    sessions: {
      ...options.sessions,
      async create() {
        throw new Error("private store details");
      },
    },
  });
  for (const [auth, status, error] of [
    [unavailableProvider, 502, "github-authentication-failed"],
    [unavailableStore, 503, "authentication-unavailable"],
  ] as const) {
    const { response } = await completeSignIn(auth);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expectUncached(response);
  }
});

test("session reads apply the current grant and absolute expiry", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const incoming = readSession(session);
  const restricted = new GitHubAuth({
    ...options,
    grants: new GitHubGrants("101:read-only:windows"),
  });
  const denied = new GitHubAuth({ ...options, grants: new GitHubGrants("") });
  const expired = new GitHubAuth({
    ...options,
    now: () => now + defaultIdleSeconds * 1000,
  });
  const response = await restricted.handle(incoming);
  expect(await response.json()).toMatchObject({
    githubUserId: 101,
    role: "read-only",
    pools: ["windows"],
    capabilities: {
      pool: ["view-status", "view-usage", "view-policy"],
      installation: [],
    },
  });
  expect((await denied.handle(incoming)).status).toBe(401);
  expect(await denied.readPrincipal(incoming)).toBeNull();
  expect((await expired.handle(incoming)).status).toBe(401);
});

test("a session lookup outage denies protected requests and returns a safe session error", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const unavailable = new GitHubAuth({
    ...options,
    sessions: {
      ...options.sessions,
      async find() {
        throw new Error("private store details");
      },
    },
  });
  await expectUnavailable(await unavailable.handle(readSession(session)));
  // Protected routes answer 503 rather than treating the viewer as signed out.
  await expect(unavailable.readPrincipal(readPools(session))).rejects.toThrow();
});

test("stalled session operations time out without reporting success", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const csrfToken = await readCsrf(auth, session);
  const signals: Array<AbortSignal | undefined> = [];
  const stall = (signal?: AbortSignal) => {
    signals.push(signal);
    return new Promise<never>(() => {});
  };
  const unavailable = new GitHubAuth({
    ...options,
    sessionStoreTimeoutMs: 50,
    sessions: {
      ...options.sessions,
      create(_record, signal?: AbortSignal) {
        return stall(signal);
      },
      find(_key, signal?: AbortSignal) {
        return stall(signal);
      },
    },
  });
  const unavailableLogout = new GitHubAuth({
    ...options,
    sessionStoreTimeoutMs: 50,
    sessions: {
      ...options.sessions,
      revoke(_key, _at, signal?: AbortSignal) {
        return stall(signal);
      },
    },
  });
  const attempt = await start(unavailable);

  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => deadline.resolve(null), 1_000);
  try {
    const requests = Promise.all([
      unavailable.handle(callback(attempt.state, attempt.transaction)),
      unavailable.handle(readSession(session)),
      unavailable.readPrincipal(readPools(session)).then(
        () => "resolved",
        (error: Error) => error.message,
      ),
      unavailableLogout.handle(logout(session, csrfToken)),
    ]);
    const responses = await Promise.race([requests, deadline.promise]);
    // Parallel /v1/session + readPrincipal share one in-flight store lookup (create + find + revoke = 3).
    expect(signals).toHaveLength(3);
    expect(responses).not.toBeNull();
    const [login, sessionRead, principal, signOut] = responses!;
    await Promise.all([login, sessionRead, signOut].map(expectUnavailable));
    // A timed-out lookup rejects, so a protected route answers 503.
    expect(principal).toBe("Session store operation timed out");
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  } finally {
    clearTimeout(timer);
  }
}, 8_000);

test("logout requires the canonical Origin and CSRF for that session before revoking it", async () => {
  const { auth, records } = fixture();
  const first = await signIn(auth);
  const second = await signIn(auth);
  const csrfToken = await readCsrf(auth, first.session);

  const rejected = await Promise.all(
    [
      logout(first.session, csrfToken, ""),
      logout(first.session, csrfToken, "https://other.example.org"),
      logout(first.session),
      logout(second.session, csrfToken),
    ].map(async (incoming) => (await auth.handle(incoming)).status),
  );
  expect(rejected).toEqual([403, 403, 403, 403]);
  expect(
    [...records.values()].every((record) => record.revokedAt === null),
  ).toBe(true);

  const success = await auth.handle(logout(first.session, csrfToken));
  expect(success.status).toBe(204);
  expect(success.headers.get("Cache-Control")).toBe("private, no-store");
  expect(cookie(success)).toContain("Max-Age=0");
  expect((await auth.handle(readSession(first.session))).status).toBe(401);
  expect((await auth.handle(readSession(second.session))).status).toBe(200);
});

test("logging out after grant removal keeps the session revoked after restoration", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const csrfToken = await readCsrf(auth, session);
  const removed = new GitHubAuth({ ...options, grants: new GitHubGrants("") });
  expect((await removed.handle(readSession(session))).status).toBe(401);

  const response = await removed.handle(logout(session, csrfToken));
  expect(response.status).toBe(204);
  expect(cookie(response)).toContain("Max-Age=0");
  expect((await auth.handle(readSession(session))).status).toBe(401);
  expect(await auth.readPrincipal(readPools(session))).toBeNull();
});

test("rejects invalid HTTPS origins and session keys at setup", () => {
  const { options } = fixture();
  for (const publicUrl of [
    "http://ci-admin.example.org",
    "https://ci-admin.example.org/path",
    "https://user@ci-admin.example.org",
    "invalid",
  ]) {
    expect(() => new GitHubAuth({ ...options, publicUrl })).toThrow(
      "Invalid PUBLIC_URL",
    );
  }
  expect(
    () => new GitHubAuth({ ...options, sessionKey: "replace-me" }),
  ).toThrow("Invalid SESSION_KEY");
});

test("a direct unsafe application request requires same-origin, session-bound CSRF", async () => {
  const { auth } = fixture();
  const first = await signIn(auth);
  const second = await signIn(auth);
  const csrfToken = await readCsrf(auth, first.session);

  const mutate = (session: string, csrf?: string, origin?: string) =>
    auth.readPrincipal(
      unsafe("/v1/pools/linux/operations", session, csrf, origin),
    );
  expect(
    await Promise.all([
      mutate(first.session, undefined, ""),
      mutate(first.session, csrfToken, ""),
      mutate(first.session),
      mutate(first.session, csrfToken, "https://other.example.org"),
      mutate(second.session, csrfToken),
    ]),
  ).toEqual([null, null, null, null, null]);
  expect(await mutate(first.session, csrfToken)).toEqual(manager);
});

test("rejects a GitHub token with prior scopes before using it", async () => {
  const { auth, records, requests } = fixture(101, "repo,user");
  const { response } = await completeSignIn(auth);
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({
    error: "github-authentication-failed",
  });
  expect(requests.map(({ url }) => url)).toEqual([tokenUrl]);
  expect(records.size).toBe(0);
});

test("parses session cookies cleanly across surrounding cookies and rejects duplicates or spoofed origins", async () => {
  const { auth, lookups } = fixture();
  const { session } = await signIn(auth);
  lookups.length = 0;

  // Surrounding cookies and whitespace still resolve the session.
  expect(
    await auth.readPrincipal(readPools(`other=1;  ${session} ; trailing=2;`)),
  ).toEqual(manager);
  expect(lookups).toHaveLength(1);

  // Explicit default HTTPS port matches canonical origin and reuses the short-lived session cache.
  expect(
    await auth.readPrincipal(
      withSession("https://ci-admin.example.org:443/v1/pools", session),
    ),
  ).toEqual(manager);
  expect(lookups).toHaveLength(1);

  // Duplicate session cookie and spoofed-prefix origin are rejected before any store lookup.
  expect(
    await auth.readPrincipal(readPools(`${session}; ${session}`)),
  ).toBeNull();
  expect(
    await auth.readPrincipal(
      withSession(
        "https://ci-admin.example.org.evil.invalid/v1/pools",
        session,
      ),
    ),
  ).toBeNull();
  expect(lookups).toHaveLength(1);
});

test("parallel /v1/session and readPrincipal share one store lookup and logout invalidates cache immediately", async () => {
  let clock = now;
  const { options } = fixture();
  let findCalls = 0;
  const gate = Promise.withResolvers<void>();
  let gated = true;
  const auth = new GitHubAuth({
    ...options,
    now: () => clock,
    sessionCacheTtlMs: 5_000,
    sessions: {
      ...options.sessions,
      async find(key, signal) {
        findCalls++;
        if (gated) await gate.promise;
        return options.sessions.find(key, signal);
      },
    },
  });
  const { session } = await signIn(auth);
  findCalls = 0;

  // Fire /v1/session and readPrincipal (/v1/fleet) concurrently: must perform ONE store lookup.
  const sessionReq = readSession(session);
  const fleetReq = withSession("/v1/fleet", session);
  const pendingSession = auth.handle(sessionReq);
  const pendingPrincipal = auth.readPrincipal(fleetReq);
  gate.resolve();
  gated = false;
  const [sessionRes, principal] = await Promise.all([
    pendingSession,
    pendingPrincipal,
  ]);
  expect(sessionRes.status).toBe(200);
  expect(sessionRes.headers.get("Server-Timing")).toContain("session;dur=");
  expect(principal).toMatchObject({ githubUserId: 101, role: "manager" });
  expect(findCalls).toBe(1);

  const { csrfToken } = (await sessionRes.json()) as { csrfToken: string };

  // Follow-up read within 5s hits cache without another store lookup.
  const cachedRes = await auth.handle(sessionReq);
  expect(cachedRes.status).toBe(200);
  expect(cachedRes.headers.get("Server-Timing")).toContain('desc="cache"');
  expect(findCalls).toBe(1);

  // Advancing past 5s expires the cache and triggers a fresh store lookup.
  clock += 5_000;
  expect((await auth.handle(sessionReq)).status).toBe(200);
  expect(findCalls).toBe(2);

  // Logout immediately invalidates the cached token (even within the 5s window).
  const logoutRes = await auth.handle(logout(session, csrfToken));
  expect(logoutRes.status).toBe(204);
  expect((await auth.handle(sessionReq)).status).toBe(401);
  expect(await auth.readPrincipal(fleetReq)).toBeNull();
});

test("OAuth callback logs step timings, invokes onSignIn, and enforces overall deadline with HTML error page", async () => {
  const logged: unknown[] = [];
  const signedIn: Array<{ githubUserId: number; login: string }> = [];
  const { options } = fixture();
  const auth = new GitHubAuth({
    ...options,
    log: (event, detail) => logged.push({ event, detail }),
    onSignIn: (identity) => signedIn.push(identity),
  });
  await signIn(auth);
  expect(signedIn).toEqual([{ githubUserId: 101, login: "renamed-account" }]);
  expect(logged).toContainEqual(
    expect.objectContaining({
      event: "oauth-sign-in",
      detail: expect.objectContaining({
        outcome: "ok",
        tokenExchangeMs: expect.any(Number),
        userLookupMs: expect.any(Number),
        sessionWriteMs: expect.any(Number),
        totalMs: expect.any(Number),
      }),
    }),
  );

  // Stalled GitHub token exchange hits the overall callback deadline and returns a clear HTML error page.
  const slowLogged: unknown[] = [];
  const slowAuth = new GitHubAuth({
    ...options,
    oauthCallbackTimeoutMs: 60,
    log: (event, detail) => slowLogged.push({ event, detail }),
    fetch: (_url, init) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      }),
  });
  const flow = await start(slowAuth);
  const started = performance.now();
  const htmlTimeout = await slowAuth.handle(
    request(
      `/auth/github/callback?code=fixture-oauth-code&state=${flow.state}`,
      {
        headers: { Cookie: flow.transaction, Accept: "text/html" },
      },
    ),
  );
  expect(performance.now() - started).toBeLessThan(500);
  expect(htmlTimeout.status).toBe(504);
  expect(htmlTimeout.headers.get("Content-Type")).toContain("text/html");
  const body = await htmlTimeout.text();
  expect(body).toContain("Sign-in timed out");
  expect(body).not.toContain("fixture-client-secret");
  expect(slowLogged).toContainEqual(
    expect.objectContaining({
      event: "oauth-sign-in",
      detail: expect.objectContaining({ outcome: "timeout" }),
    }),
  );
});

test("slides active sessions past the 7-day idle window with a 1-hour write throttle and caps at 30 days", async () => {
  const { options, records, touches } = fixture();
  let currentTime = now;
  const auth = new GitHubAuth({ ...options, now: () => currentTime });
  const { session } = await signIn(auth);
  const [key] = [...records.keys()];
  const storedExpiry = () => records.get(key!)?.expiresAt;

  // Within 1 hour: readPrincipal and GET /v1/session do not touch the store.
  currentTime = now + 30 * 60 * 1_000;
  expect(await auth.readPrincipal(readPools(session))).toEqual(manager);
  expect(touches).toHaveLength(0);

  currentTime = now + 60 * 60 * 1_000;
  const atThrottleBoundary = await auth.handle(readSession(session));
  expect(atThrottleBoundary.status).toBe(200);
  expect(touches).toHaveLength(0);
  expect(cookie(atThrottleBoundary)).toContain(
    `Max-Age=${defaultIdleSeconds - 3_600}`,
  );

  // Past 1 hour: readPrincipal extends stored expiry once; an immediate follow-up hits cache without double-touching.
  currentTime = now + 60 * 60 * 1_000 + 1;
  expect(await auth.readPrincipal(readPools(session))).not.toBeNull();
  expect(touches).toHaveLength(1);
  expect(storedExpiry()).toBe(currentTime + defaultIdleSeconds * 1000);
  expect(await auth.readPrincipal(readPools(session))).not.toBeNull();
  const cachedAfterTouch = await auth.handle(readSession(session));
  expect(cachedAfterTouch.status).toBe(200);
  expect(cachedAfterTouch.headers.get("Server-Timing")).toContain(
    'desc="cache"',
  );
  expect(await cachedAfterTouch.json()).toMatchObject({
    expiresAt: currentTime + defaultIdleSeconds * 1000,
  });
  expect(touches).toHaveLength(1);

  // Periodic activity carries the session past the original 7-day idle expiry and refreshes cookie Max-Age.
  for (let day = 5; day <= 25; day += 5) {
    currentTime = now + day * 86_400_000;
    const response = await auth.handle(readSession(session));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const expectedExpiresAt = Math.min(
      currentTime + defaultIdleSeconds * 1000,
      now + defaultMaxSeconds * 1000,
    );
    const expectedMaxAge = Math.floor((expectedExpiresAt - currentTime) / 1000);
    expect(await response.json()).toMatchObject({
      expiresAt: expectedExpiresAt,
    });
    const refreshed = cookie(response);
    expect(refreshed).toContain(`Max-Age=${expectedMaxAge}`);
    assertCookieSecurity(refreshed);
    expect(storedExpiry()).toBe(expectedExpiresAt);
  }

  // On day 25 the remaining lifetime is 5 days (clamped to the 30-day absolute cap, not 7 days).
  expect(storedExpiry()).toBe(now + defaultMaxSeconds * 1000);

  // At day 30, continuous activity still hits the absolute cap and ends the session.
  currentTime = now + defaultMaxSeconds * 1000;
  const expired = await auth.handle(readSession(session));
  expect(expired.status).toBe(401);
  expect(cookie(expired)).toBeUndefined();
  expect(await auth.readPrincipal(readPools(session))).toBeNull();
});

test("a failed or timed-out session touch behaves like a store error and does not sign the user out", async () => {
  const { options } = fixture();
  let currentTime = now;
  const auth = new GitHubAuth({ ...options, now: () => currentTime });
  const { session } = await signIn(auth);

  currentTime = now + 2 * 3_600_000;
  const failingTouch = new GitHubAuth({
    ...options,
    now: () => currentTime,
    sessions: {
      ...options.sessions,
      async touch() {
        throw new Error("write unavailable");
      },
    },
  });
  await expectUnavailable(await failingTouch.handle(readSession(session)));
  await expect(failingTouch.readPrincipal(readPools(session))).rejects.toThrow(
    "write unavailable",
  );

  let observedSignal: AbortSignal | undefined;
  const stalledTouch = new GitHubAuth({
    ...options,
    now: () => currentTime,
    sessionStoreTimeoutMs: 50,
    sessions: {
      ...options.sessions,
      touch(_key, _expiresAt, signal) {
        observedSignal = signal;
        return new Promise<never>(() => {});
      },
    },
  });
  await expectUnavailable(await stalledTouch.handle(readSession(session)));
  expect(observedSignal?.aborted).toBe(true);
});

test("supports custom idleSeconds and maxSeconds and never extends pre-migration sessions past original expiry", async () => {
  const { options, records, touches } = fixture();
  let currentTime = now;
  const custom = new GitHubAuth({
    ...options,
    idleSeconds: 900,
    maxSeconds: 1_800,
    now: () => currentTime,
  });
  const { session, rawCookie } = await signIn(custom);
  expect(rawCookie).toContain("Max-Age=900");

  // Minimum 900s idle window still slides on activity and caps at maxSeconds (1800s).
  currentTime = now + 600_000;
  const renewed = await custom.handle(readSession(session));
  expect(renewed.status).toBe(200);
  expect(touches).toHaveLength(1);
  expect(cookie(renewed)).toContain("Max-Age=900");

  currentTime = now + 1_200_000;
  const nearCap = await custom.handle(readSession(session));
  expect(nearCap.status).toBe(200);
  expect(cookie(nearCap)).toContain("Max-Age=600");

  currentTime = now + 1_800_000;
  expect((await custom.handle(readSession(session))).status).toBe(401);

  // Pre-migration session (absoluteExpiresAt === expiresAt) stays valid until expiry without sliding past it.
  currentTime = now;
  const standard = () => new GitHubAuth({ ...options, now: () => currentTime });
  const { session: legacySession } = await signIn(standard());
  const legacyKey = sha256(legacySession.split("=")[1]!);
  const legacyRecord = records.get(legacyKey)!;
  const legacyExpiry = now + 3_600_000;
  records.set(legacyKey, {
    ...legacyRecord,
    expiresAt: legacyExpiry,
    absoluteExpiresAt: legacyExpiry,
  });
  touches.length = 0;

  currentTime = now + 1_800_000;
  const activeLegacy = await standard().handle(readSession(legacySession));
  expect(activeLegacy.status).toBe(200);
  expect(touches).toHaveLength(0);
  expect(records.get(legacyKey)?.expiresAt).toBe(legacyExpiry);
  expect(cookie(activeLegacy)).toContain("Max-Age=1800");

  currentTime = legacyExpiry;
  expect((await standard().handle(readSession(legacySession))).status).toBe(
    401,
  );

  expect(() => new GitHubAuth({ ...options, idleSeconds: 0 })).toThrow(
    "Invalid SESSION_IDLE_TIMEOUT_SECONDS",
  );
  expect(
    () => new GitHubAuth({ ...options, idleSeconds: 1_800, maxSeconds: 900 }),
  ).toThrow("Invalid SESSION_MAX_LIFETIME_SECONDS");
});

test("logout does not extend the session before revoking it", async () => {
  const { options, touches } = fixture();
  let currentTime = now;
  const auth = new GitHubAuth({ ...options, now: () => currentTime });
  const { session } = await signIn(auth);
  const csrfToken = await readCsrf(auth, session);
  touches.length = 0;

  currentTime = now + 2 * 3_600_000;
  const response = await auth.handle(logout(session, csrfToken));
  expect(response.status).toBe(204);
  expect(cookie(response)).toContain("Max-Age=0");
  expect(touches).toHaveLength(0);
});

test("invite start requires a same-origin POST and binds only the digest to a valid OAuth callback", async () => {
  const { options, requests } = fixture();
  const logs: unknown[] = [];
  const accepted: (string | undefined)[] = [];
  const auth = new GitHubAuth({
    ...options,
    log: (...args) => logs.push(args),
    access: {
      async resolve() {
        return null;
      },
      async signIn(record, inviteHash) {
        accepted.push(inviteHash);
        return options.grants.summarize(record.githubUserId);
      },
    },
  });
  const invite = Buffer.alloc(32, 123).toString("base64url");
  const endpoint = "/auth/github/start";
  const post = (origin: string, body = invite, type = "text/plain") =>
    request(endpoint, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": type },
      body,
    });
  for (const [incoming, status] of [
    [request(endpoint + "?invite=" + invite), 400],
    [post("https://other.example"), 403],
    [post(""), 403],
    [post(publicUrl, "short"), 400],
    [post(publicUrl, invite, "application/json"), 415],
  ] as const) {
    const rejected = await auth.handle(incoming);
    expect(rejected.status).toBe(status);
    expect(rejected.headers.getSetCookie()).toEqual([]);
    expect(await rejected.text()).not.toContain(invite);
  }
  const response = await auth.handle(post(publicUrl));
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const location = new URL((await response.json()).location);
  expect(location.origin + location.pathname).toBe(
    "https://github.com/login/oauth/authorize",
  );
  expect(location.href).not.toContain(invite);
  const cookie = response.headers.getSetCookie()[0]!;
  assertCookieSecurity(cookie);
  expect(cookie).not.toContain(invite);
  const transaction = cookie.split(";")[0]!;
  const state = location.searchParams.get("state")!;
  const mismatch = state.slice(0, -1) + (state.endsWith("a") ? "b" : "a");
  expect((await auth.handle(callback(mismatch, transaction))).status).toBe(400);
  expect(accepted).toEqual([]);
  expect(requests).toEqual([]);
  expect((await auth.handle(callback(state, transaction))).status).toBe(302);
  expect(accepted).toEqual([sha256(invite)]);
  expect(JSON.stringify(logs)).not.toContain(invite);
  for (const { url, init } of requests) {
    expect(url).not.toContain(invite);
    expect(String(init.body)).not.toContain(invite);
  }
});

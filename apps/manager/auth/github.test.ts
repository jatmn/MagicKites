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
const tokenFixture = "github-fixture-token";
const clientSecret = "oauth-fixture-secret";

function fixture(githubId = 101, scope = "") {
  const records = new Map<string, SessionRecord>();
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const lookups: string[] = [];
  const store: SessionStore = {
    async create(record) { records.set(record.tokenHash, { ...record }); },
    async find(key) {
      lookups.push(key);
      return records.get(key) ?? null;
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
      return Response.json({ access_token: tokenFixture, token_type: "bearer", scope });
    }
    if (url === userUrl) {
      return Response.json({ id: githubId, login: "renamed-account", email: "ignore-this" });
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
  return { options, records, requests, lookups, auth: new GitHubAuth(options) };
}

function request(path: string, init?: RequestInit) {
  return new Request(new URL(path, publicUrl), init);
}

function cookie(response: Response, name: string): string {
  return response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))!;
}

async function start(auth: GitHubAuth, cookieHeader = "") {
  const response = await auth.handle(request("/auth/github/start?returnTo=https://elsewhere.invalid/", {
    headers: { Cookie: cookieHeader },
  }));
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
  return request(`/auth/github/callback?state=${state}&code=fixture-code${extraParams}`, {
    headers: { Cookie: transaction },
  });
}

async function signIn(auth: GitHubAuth) {
  const transaction = await start(auth);
  const response = await auth.handle(callback(transaction.state, transaction.transaction,
    "&returnTo=https://elsewhere.invalid/"));
  const rawCookie = cookie(response, "__Host-bk-bunny-session");
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe("/");
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.getSetCookie()).toEqual([rawCookie]);
  return { ...transaction, rawCookie, session: rawCookie.split(";")[0]! };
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
  expect(first.location.origin + first.location.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(first.location.searchParams.get("client_id")).toBe("oauth-fixture-id");
  expect(first.location.searchParams.get("redirect_uri")).toBe(publicUrl + "/auth/github/callback");
  expect(first.location.searchParams.get("code_challenge_method")).toBe("S256");
  expect(first.location.searchParams.has("scope")).toBe(false);
  expect(first.state).not.toBe(second.state);
  expect(first.cookieName).toStartWith("__Host-");
  expect(first.transaction.slice(first.cookieName.length + 1)).not.toContain(first.state);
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
    [request("/auth/github/start", { headers: { Host: "other.example.org" } }), 400],
    [request("https://default.bunny.invalid/v1/session", { headers }), 400],
    [request("/v1/session", { headers: { ...headers, Host: "other.example.org" } }), 400],
    [request("/v1/session", { method: "POST", headers }), 405],
    [request("/auth/github/callback", { method: "POST" }), 405],
    [request("/auth/logout", { headers }), 405],
    [request("/v1/pools", { headers }), 404],
    [request("/v1/session", { headers: { Authorization: "Bearer arbitrary" } }), 401],
  ] as const;
  for (const [incoming, status] of invalid) {
    const response = await auth.handle(incoming);
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect(await auth.readPrincipal(request("https://default.bunny.invalid/v1/pools", { headers }))).toBeNull();
  expect(requests).toEqual([]);
  expect(lookups).toEqual([]);
});

test("rejects mismatched, altered, duplicated and expired OAuth transactions before GitHub calls", async () => {
  const { auth, requests, options } = fixture();
  const { transaction, state, cookieName } = await start(auth);
  const offset = cookieName.length + 8;
  const character = transaction.charAt(offset);
  const tampered = transaction.slice(0, offset) + (character === "A" ? "B" : "A") + transaction.slice(offset + 1);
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
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.getSetCookie()).toEqual([]);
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
      expect(response.headers.getSetCookie()).toEqual([cookie(response, "__Host-bk-bunny-session")]);
    }
  }
  expect(requests.map(({ url }) => url)).toEqual([
    tokenUrl, userUrl, tokenUrl, userUrl, tokenUrl, userUrl, tokenUrl, userUrl,
  ]);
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
    const rejected = await auth.handle(request("/auth/github/start", { headers: { Cookie: cookieHeader() } }));
    expect(rejected.status).toBe(429);
    expect(await rejected.json()).toEqual({ error: "too-many-oauth-transactions" });
    expect(rejected.headers.getSetCookie()).toEqual([]);
    expect(rejected.headers.get("Cache-Control")).toBe("private, no-store");
  }

  expect(Buffer.byteLength(cookieHeader())).toBeLessThan(1.2 * 1024);
  expect((await auth.handle(request("/v1/session", { headers: { Cookie: cookieHeader() } }))).status).toBe(200);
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
      inFlight.then(() => { throw new Error("Callback returned before the exchange started"); }),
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

    const response = await auth.handle(callback(replacement.state, cookieHeader()));
    expect(response.status).toBe(302);
    expect(completed.headers.getSetCookie()).toEqual([cookie(completed, "__Host-bk-bunny-session")]);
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
    request(`/auth/github/callback?state=${cancelled.state}&error=access_denied`, {
      headers: { Cookie: cancelled.transaction },
    }),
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
  expect(rawCookie).toContain("Max-Age=3600");
  assertCookieSecurity(rawCookie);
  expect(requests.map(({ url, init }) => [url, init.method, init.redirect])).toEqual([
    [tokenUrl, "POST", "error"], [userUrl, "GET", "error"],
  ]);
  const body = new URLSearchParams(requests[0]!.init.body as URLSearchParams);
  const verifier = body.get("code_verifier")!;
  expect(body.get("client_secret")).toBe(clientSecret);
  expect(body.get("redirect_uri")).toBe(publicUrl + "/auth/github/callback");
  expect(body.get("code")).toBe("fixture-code");
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(location.searchParams.get("code_challenge")!);
  expect(new Headers(requests[1]!.init.headers).get("Authorization")).toBe(`Bearer ${tokenFixture}`);

  const key = createHash("sha256").update(rawSessionToken).digest("base64url");
  const expectedCsrf = createHash("sha256").update(`csrf-token:${rawSessionToken}`).digest("base64url");
  const expectedVerifier = createHash("sha256").update(expectedCsrf).digest("base64url");
  expect([...records.keys()]).toEqual([key]);
  expect(records.get(key)).toMatchObject({
    tokenHash: key, csrfVerifier: expectedVerifier, githubUserId: 101, login: "renamed-account",
    expiresAt: now + 3_600_000, revokedAt: null,
  });
  const signedIn = await auth.handle(request("/v1/session", { headers: { Cookie: session } }));
  expect(signedIn.status).toBe(200);
  expect(signedIn.headers.get("Cache-Control")).toBe("private, no-store");
  const payload = await signedIn.json() as { csrfToken: string };
  expect(payload).toMatchObject({
    githubUserId: 101, login: "renamed-account", role: "manager", pools: ["linux"],
    csrfToken: expectedCsrf,
    capabilities: {
      pool: [
        "view-status", "view-usage", "view-policy", "edit-schedule", "edit-scaling-policy",
        "set-manual-override", "pause-agent", "resume-agent", "replace-runner", "retire-runner",
        "view-logs", "start-pool", "stop-pool", "set-operating-limit", "scale", "set-runner-name-pattern", "set-runner-resources",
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
  expect(await auth.readPrincipal(request("/v1/pools", { headers: { Cookie: session } }))).toEqual({
    githubUserId: 101, login: "renamed-account", role: "manager",
  });
});

test("denies an unenrolled numeric ID", async () => {
  const { auth, records } = fixture(102);
  const flow = await start(auth);
  const response = await auth.handle(callback(flow.state, flow.transaction));
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(records.size).toBe(0);
});

test("provider and storage failures expose safe error responses", async () => {
  const { options } = fixture();
  const unavailableProvider = new GitHubAuth({
    ...options, fetch: async () => new Response("private provider error and token", { status: 500 }),
  });
  const unavailableStore = new GitHubAuth({
    ...options, sessions: { ...options.sessions, async create() { throw new Error("private store details"); } },
  });
  for (const [auth, status, error] of [
    [unavailableProvider, 502, "github-authentication-failed"],
    [unavailableStore, 503, "authentication-unavailable"],
  ] as const) {
    const flow = await start(auth);
    const response = await auth.handle(callback(flow.state, flow.transaction));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.getSetCookie()).toEqual([]);
  }
});

test("session reads apply the current grant and absolute expiry", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const incoming = request("/v1/session", { headers: { Cookie: session } });
  const restricted = new GitHubAuth({ ...options, grants: new GitHubGrants("101:read-only:windows") });
  const denied = new GitHubAuth({ ...options, grants: new GitHubGrants("") });
  const expired = new GitHubAuth({ ...options, now: () => now + 3_600_000 });
  const response = await restricted.handle(incoming);
  expect(await response.json()).toMatchObject({
    githubUserId: 101, role: "read-only", pools: ["windows"],
    capabilities: { pool: ["view-status", "view-usage", "view-policy"], installation: [] },
  });
  expect((await denied.handle(incoming)).status).toBe(401);
  expect(await denied.readPrincipal(incoming)).toBeNull();
  expect((await expired.handle(incoming)).status).toBe(401);
});

test("a session lookup outage denies protected requests and returns a safe session error", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const unavailable = new GitHubAuth({
    ...options, sessions: { ...options.sessions, async find() { throw new Error("private store details"); } },
  });
  const headers = { Cookie: session };

  const response = await unavailable.handle(request("/v1/session", { headers }));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "authentication-unavailable" });
  // Protected routes answer 503 rather than treating the viewer as signed out.
  await expect(unavailable.readPrincipal(request("/v1/pools", { headers }))).rejects.toThrow();
});

test("stalled session operations time out without reporting success", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const sessionRequest = request("/v1/session", { headers: { Cookie: session } });
  const { csrfToken } = await (await auth.handle(sessionRequest)).json() as { csrfToken: string };
  const signals: Array<AbortSignal | undefined> = [];
  const stall = (signal?: AbortSignal) => {
    signals.push(signal);
    return new Promise<never>(() => {});
  };
  const unavailable = new GitHubAuth({
    ...options, sessionStoreTimeoutMs: 50, sessions: {
      ...options.sessions,
      create(_record, signal?: AbortSignal) { return stall(signal); },
      find(_key, signal?: AbortSignal) { return stall(signal); },
    },
  });
  const unavailableLogout = new GitHubAuth({
    ...options, sessionStoreTimeoutMs: 50, sessions: {
      ...options.sessions,
      revoke(_key, _at, signal?: AbortSignal) { return stall(signal); },
    },
  });
  const attempt = await start(unavailable);
  const logout = request("/auth/logout", {
    method: "POST", headers: { Cookie: session, Origin: publicUrl, "X-CSRF-Token": csrfToken },
  });

  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => deadline.resolve(null), 1_000);
  try {
    const requests = Promise.all([
      unavailable.handle(callback(attempt.state, attempt.transaction)),
      unavailable.handle(sessionRequest),
      unavailable.readPrincipal(request("/v1/pools", { headers: { Cookie: session } }))
        .then(() => "resolved", (error: Error) => error.message),
      unavailableLogout.handle(logout),
    ]);
    const responses = await Promise.race([requests, deadline.promise]);
    expect(signals).toHaveLength(4);
    expect(responses).not.toBeNull();
    const [login, sessionRead, principal, signOut] = responses!;
    for (const response of [login, sessionRead, signOut]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "authentication-unavailable" });
      expect(cookie(response, "__Host-bk-bunny-session")).toBeUndefined();
    }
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
  const sessionRequest = request("/v1/session", { headers: { Cookie: first.session } });
  const sessionResponse = await auth.handle(sessionRequest);
  const { csrfToken } = await sessionResponse.json() as { csrfToken: string };

  const logout = (session: string, origin?: string, csrf?: string) => auth.handle(request("/auth/logout", {
    method: "POST",
    headers: {
      Cookie: session,
      ...(origin ? { Origin: origin } : {}),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    },
  }));

  expect((await logout(first.session, undefined, csrfToken)).status).toBe(403);
  expect((await logout(first.session, "https://other.example.org", csrfToken)).status).toBe(403);
  expect((await logout(first.session, publicUrl)).status).toBe(403);
  expect((await logout(second.session, publicUrl, csrfToken)).status).toBe(403);
  expect([...records.values()].every((record) => record.revokedAt === null)).toBe(true);

  const success = await logout(first.session, publicUrl, csrfToken);
  expect(success.status).toBe(204);
  expect(success.headers.get("Cache-Control")).toBe("private, no-store");
  expect(cookie(success, "__Host-bk-bunny-session")).toContain("Max-Age=0");
  expect((await auth.handle(sessionRequest)).status).toBe(401);
  expect((await auth.handle(request("/v1/session", { headers: { Cookie: second.session } }))).status).toBe(200);
});

test("logging out after grant removal keeps the session revoked after restoration", async () => {
  const { auth, options } = fixture();
  const { session } = await signIn(auth);
  const sessionRequest = request("/v1/session", { headers: { Cookie: session } });
  const { csrfToken } = await (await auth.handle(sessionRequest)).json() as { csrfToken: string };
  const removed = new GitHubAuth({ ...options, grants: new GitHubGrants("") });
  expect((await removed.handle(sessionRequest)).status).toBe(401);

  const logout = await removed.handle(request("/auth/logout", {
    method: "POST", headers: { Cookie: session, Origin: publicUrl, "X-CSRF-Token": csrfToken },
  }));
  expect(logout.status).toBe(204);
  expect(cookie(logout, "__Host-bk-bunny-session")).toContain("Max-Age=0");
  expect((await auth.handle(sessionRequest)).status).toBe(401);
  expect(await auth.readPrincipal(request("/v1/pools", { headers: { Cookie: session } }))).toBeNull();
});

test("rejects invalid HTTPS origins and session keys at setup", () => {
  const { options } = fixture();
  for (const publicUrl of ["http://ci-admin.example.org", "https://ci-admin.example.org/path", "https://user@ci-admin.example.org", "invalid"]) {
    expect(() => new GitHubAuth({ ...options, publicUrl })).toThrow("Invalid PUBLIC_URL");
  }
  expect(() => new GitHubAuth({ ...options, sessionKey: "replace-me" })).toThrow("Invalid SESSION_KEY");
});

test("a direct unsafe application request requires same-origin, session-bound CSRF", async () => {
  const { auth } = fixture();
  const first = await signIn(auth);
  const second = await signIn(auth);
  const response = await auth.handle(request("/v1/session", { headers: { Cookie: first.session } }));
  const { csrfToken } = await response.json() as { csrfToken: string };

  const mutation = (cookie: string, headers: Record<string, string>) => auth.readPrincipal(request(
    "/v1/pools/linux/operations",
    { method: "POST", headers: { Cookie: cookie, ...headers } },
  ));
  expect(await mutation(first.session, {})).toBeNull();
  expect(await mutation(first.session, { "X-CSRF-Token": csrfToken })).toBeNull();
  expect(await mutation(first.session, { Origin: publicUrl })).toBeNull();
  expect(await mutation(first.session, { Origin: "https://other.example.org", "X-CSRF-Token": csrfToken })).toBeNull();
  expect(await mutation(second.session, { Origin: publicUrl, "X-CSRF-Token": csrfToken })).toBeNull();
  expect(await mutation(first.session, { Origin: publicUrl, "X-CSRF-Token": csrfToken })).toMatchObject({
    githubUserId: 101,
    role: "manager",
  });
});

test("rejects a GitHub token with prior scopes before using it", async () => {
  const { auth, records, requests } = fixture(101, "repo,user");
  const flow = await start(auth);
  const response = await auth.handle(callback(flow.state, flow.transaction));
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "github-authentication-failed" });
  expect(requests.map(({ url }) => url)).toEqual([tokenUrl]);
  expect(records.size).toBe(0);
});

test("parses session cookies cleanly across surrounding cookies and rejects duplicates or spoofed origins", async () => {
  const { auth, lookups } = fixture();
  const { session } = await signIn(auth);
  lookups.length = 0;

  // Surrounding cookies and whitespace still resolve the session.
  expect(await auth.readPrincipal(request("/v1/pools", {
    headers: { Cookie: `other=1;  ${session} ; trailing=2;` },
  }))).toEqual({ githubUserId: 101, login: "renamed-account", role: "manager" });
  expect(lookups).toHaveLength(1);

  // Explicit default HTTPS port matches canonical origin.
  expect(await auth.readPrincipal(new Request("https://ci-admin.example.org:443/v1/pools", {
    headers: { Cookie: session },
  }))).toEqual({ githubUserId: 101, login: "renamed-account", role: "manager" });
  expect(lookups).toHaveLength(2);

  // Duplicate session cookie and spoofed-prefix origin are rejected before any store lookup.
  expect(await auth.readPrincipal(request("/v1/pools", {
    headers: { Cookie: `${session}; ${session}` },
  }))).toBeNull();
  expect(await auth.readPrincipal(new Request("https://ci-admin.example.org.evil.invalid/v1/pools", {
    headers: { Cookie: session },
  }))).toBeNull();
  expect(lookups).toHaveLength(2);
});

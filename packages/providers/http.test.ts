import { afterEach, expect, test } from "bun:test";
import {
  readProviderJson,
  readProviderResponse,
  sendProviderWrite,
} from "./http.ts";

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

function serve(fetchHandler: (request: Request) => Response) {
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: fetchHandler,
  });
  server = local;
  return {
    url: local.url,
    fetch,
    headers: { Authorization: "Bearer fixture-token" },
  };
}

test("retries a rate-limited read and returns JSON with pagination headers", async () => {
  const credentials: (string | null)[] = [];
  const options = serve((request) => {
    credentials.push(request.headers.get("Authorization"));
    return credentials.length === 1
      ? new Response("ignored", {
          status: 429,
          headers: { "Retry-After": "0" },
        })
      : Response.json([{ id: 1 }], {
          headers: { Link: '</next>; rel="next"' },
        });
  });

  const page = await readProviderResponse(options);
  expect(page.data).toEqual([{ id: 1 }]);
  expect(page.headers.get("Link")).toBe('</next>; rel="next"');
  expect(credentials).toEqual(["Bearer fixture-token", "Bearer fixture-token"]);
});

test("stops if Retry-After exceeds the read deadline", async () => {
  let calls = 0;
  const options = serve(() => {
    calls++;
    return new Response("wait", {
      status: 429,
      headers: { "Retry-After": "120" },
    });
  });

  await expect(readProviderJson(options)).rejects.toMatchObject({
    kind: "rate-limited",
    status: 429,
    retryAfterMs: 120_000,
  });
  expect(calls).toBe(1);
});

test("classifies authorization and malformed responses without exposing provider text", async () => {
  let status = 403;
  const options = serve(
    () => new Response("internal-secret-value", { status }),
  );

  await expect(readProviderJson(options)).rejects.toMatchObject({
    kind: "forbidden",
    status: 403,
    message: "Provider read failed (forbidden)",
  });
  status = 200;
  await expect(readProviderJson(options)).rejects.toMatchObject({
    kind: "invalid-response",
    status: 200,
    message: "Provider read failed (invalid-response)",
  });
});

/** A provider whose reply body streams from `source`, recording whether the client cancelled it. */
function streaming(
  source: UnderlyingDefaultSource<Uint8Array>,
  init: ResponseInit,
) {
  let cancelled = false;
  return {
    options: {
      url: new URL("https://provider.example.org/test"),
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            ...source,
            cancel(reason) {
              cancelled = true;
              return source.cancel?.(reason);
            },
          }),
          init,
        ),
      headers: {},
    },
    wasCancelled: () => cancelled,
  };
}

const plainText = (status: number) => ({
  status,
  headers: { "Content-Type": "text/plain" },
});

test("drains small retryable error bodies to EOF and cancels oversized error streams cleanly", async () => {
  let drained = false;
  let sent = false;
  let calls = 0;
  const small = streaming(
    {
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode("rate-limited-secret"));
        } else {
          drained = true;
          controller.close();
        }
      },
    },
    { status: 429, headers: { "Retry-After": "0" } },
  );
  expect(
    await readProviderJson({
      ...small.options,
      fetch: async () =>
        ++calls === 1 ? small.options.fetch() : Response.json({ ok: true }),
    }),
  ).toEqual({ ok: true });
  expect(drained).toBe(true);

  let chunksPulled = 0;
  const oversized = streaming(
    {
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(8 * 1024));
      },
    },
    { status: 403 },
  );
  await expect(readProviderJson(oversized.options)).rejects.toMatchObject({
    kind: "forbidden",
    status: 403,
  });
  expect(oversized.wasCancelled()).toBe(true);
  expect(chunksPulled).toBeLessThanOrEqual(4);
});

test("sendProviderWrite decodes bounded JSON and handles 204 responses cleanly", async () => {
  const options = serve((request) => {
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ id: "app-1" }, { status: 201 });
  });

  expect(
    await sendProviderWrite({
      ...options,
      method: "POST",
      body: { name: "runner-1" },
    }),
  ).toEqual({ status: 201, data: { id: "app-1" } });

  expect(
    await sendProviderWrite({
      ...options,
      method: "DELETE",
    }),
  ).toEqual({ status: 204, data: undefined });
});

test("aborts stalled non-JSON error streams when signal fires and cancels them on writes", async () => {
  const controller = new AbortController();
  const read = streaming(
    {
      start() {
        setTimeout(() => controller.abort(), 20);
      },
    },
    plainText(400),
  );
  await expect(
    readProviderJson({
      ...read.options,
      signal: controller.signal,
      errorCode: { status: 400, read: () => undefined },
    }),
  ).rejects.toMatchObject({ kind: "unavailable" });
  expect(read.wasCancelled()).toBe(true);

  const write = streaming({}, plainText(400));
  await expect(
    sendProviderWrite({
      ...write.options,
      method: "POST",
      body: { name: "runner-1" },
      inspectError: () => ({}),
    }),
  ).rejects.toMatchObject({
    kind: "invalid-request",
    status: 400,
    details: { uncertain: false },
  });
  expect(write.wasCancelled()).toBe(true);
});

test.each<[string, UnderlyingDefaultSource<Uint8Array>]>([
  [
    "cancels stalled error bodies within the short drain budget without obscuring the provider status",
    {},
  ],
  [
    "does not hang past the drain budget when error-body cancel() never settles",
    { cancel: () => new Promise<void>(() => {}) },
  ],
])("%s", async (_name, source) => {
  const stalled = streaming(source, plainText(403));
  const startedAt = performance.now();
  await expect(readProviderJson(stalled.options)).rejects.toMatchObject({
    kind: "forbidden",
    status: 403,
  });
  const elapsedMs = performance.now() - startedAt;

  expect(stalled.wasCancelled()).toBe(true);
  // Must cancel on the short 250ms drain budget rather than waiting for the 5s attempt timeout.
  expect(elapsedMs).toBeLessThan(2_000);
});

test("reports a safe cause for each failed attempt without provider text", async () => {
  const causes: (string | undefined)[] = [];
  const meter = (outcome: string, _headers?: Headers, cause?: string) => {
    if (outcome === "error") causes.push(cause);
  };
  const read = (fetch: () => Promise<Response>) =>
    readProviderJson({
      url: new URL("https://provider.example.org/v1"),
      headers: {},
      fetch,
      meter,
      retry: false,
    }).catch(() => undefined);
  await read(async () => new Response("secret detail", { status: 403 }));
  await read(async () => {
    throw new TypeError("connect failed to provider.example.org");
  });
  await read(async () => new Response("{not json"));
  await read(async () => Response.json({ errors: [{ message: "secret" }] }));
  expect(causes).toEqual([
    "HTTP 403",
    "No response",
    "Unreadable response",
    "GraphQL error",
  ]);
});

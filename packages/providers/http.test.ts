import { afterEach, expect, test } from "bun:test";
import { readProviderJson, readProviderResponse } from "./http.ts";

let server: ReturnType<typeof Bun.serve> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

function serve(fetchHandler: (request: Request) => Response) {
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fetchHandler });
  server = local;
  return { url: local.url, fetch, headers: { Authorization: "Bearer fixture-token" } };
}

test("retries a rate-limited read and returns JSON with pagination headers", async () => {
  const credentials: (string | null)[] = [];
  const options = serve((request) => {
    credentials.push(request.headers.get("Authorization"));
    return credentials.length === 1
      ? new Response("ignored", { status: 429, headers: { "Retry-After": "0" } })
      : Response.json([{ id: 1 }], { headers: { Link: '</next>; rel="next"' } });
  });

  const page = await readProviderResponse(options);
  expect(page.data).toEqual([{ id: 1 }]);
  expect(page.headers.get("Link")).toBe('</next>; rel="next"');
  expect(credentials).toEqual([
    "Bearer fixture-token",
    "Bearer fixture-token",
  ]);
});

test("stops if Retry-After exceeds the read deadline", async () => {
  let calls = 0;
  const options = serve(() => {
    calls++;
    return new Response("wait", { status: 429, headers: { "Retry-After": "120" } });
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
  const options = serve(() => new Response("internal-secret-value", { status }));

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

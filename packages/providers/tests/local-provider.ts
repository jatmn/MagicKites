import type { ProviderFetch } from "../http.ts";

type Handler = (request: Request) => Response | Promise<Response>;

const handlers: Handler[] = [];
// One server answers every test and never stops, so tests that overlap cannot
// close it for each other. It does not keep the test process running.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch(request) {
    const handler = handlers[Number(request.headers.get("X-Handler"))];
    const url = request.headers.get("X-Original-Url");
    if (!handler || !url) throw new Error("unknown provider request");
    return handler(new Request(url, request));
  },
});
server.unref();

/**
 * A fetch that sends each provider request to a local server, which answers it with
 * `handler`. The handler sees the URL the request was meant for.
 */
export function localProvider(handler: Handler): ProviderFetch {
  const index = handlers.push(handler) - 1;
  return (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("X-Handler", String(index));
    headers.set("X-Original-Url", url.href);
    return globalThis.fetch(server.url, { ...init, headers });
  };
}

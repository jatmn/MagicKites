import type { ProviderFetch } from "../http.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];

/**
 * A fetch that sends each provider request to a local server, which answers it with
 * `handler`. The handler sees the URL the request was meant for. Stop the servers
 * with `stopLocalProviders` after each test.
 */
export function localProvider(
  handler: (request: Request) => Response | Promise<Response>,
): ProviderFetch {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (request) =>
      handler(
        new Request(request.headers.get("X-Original-Url") ?? "", request),
      ),
  });
  servers.push(server);
  return (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("X-Original-Url", url.href);
    return globalThis.fetch(server.url, { ...init, headers });
  };
}

export async function stopLocalProviders() {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
}

import { QueryClient } from "@tanstack/react-query";

// The manager scopes each response to the current session.
export const queries = new QueryClient({
  defaultOptions: {
    queries: {
      // Let the bounded fetch settle even if the browser reports being offline.
      networkMode: "always",
      retry: false,
      // Keep read queries warm across route switches; session/scope resets clear the cache.
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});

queries.mount();

export function resetQueries() {
  queries.clear();
}

function fetchResponse(path: string, signal: AbortSignal | undefined): Promise<Response> {
  return fetch(path, {
    credentials: "same-origin", redirect: "error", cache: "no-store",
    signal: AbortSignal.any([AbortSignal.timeout(9_000), ...(signal ? [signal] : [])]),
  });
}

/** A poller and an on-demand read can share a result while consuming independent bodies. */
export async function read(path: string, signal?: AbortSignal): Promise<Response> {
  const snapshot = await queries.fetchQuery({
    queryKey: ["manager", path],
    queryFn: async ({ signal: querySignal }) => {
      const response = await fetchResponse(path, signal ? AbortSignal.any([querySignal, signal]) : querySignal);
      return {
        body: response.body ? await response.arrayBuffer() : null,
        status: response.status, statusText: response.statusText, headers: [...response.headers],
      };
    },
  });
  return new Response(snapshot.body, snapshot);
}

export async function fetchJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetchResponse(path, signal);
  if (!response.ok) throw new Error("unavailable");
  return await response.json() as T;
}

export function readJson<T>(path: string): Promise<T> {
  return queries.fetchQuery({ queryKey: ["manager-json", path], queryFn: ({ signal }) => fetchJson<T>(path, signal) });
}

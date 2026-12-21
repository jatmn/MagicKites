import type { BunnyRegionChoice } from "../../packages/providers/bunny.ts";
import { QueryClient, useQuery } from "@tanstack/react-query";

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

export type ManagerErrorKind =
  "http" | "timeout" | "network" | "parse" | "render";

export class ManagerRequestError extends Error {
  constructor(
    readonly kind: ManagerErrorKind,
    readonly endpoint: string,
    readonly status?: number,
    readonly reason?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(
      `${endpoint} failed (${kind}${status ? ` ${status}` : ""}${reason ? `:${reason}` : ""})`,
    );
    this.name = "ManagerRequestError";
  }
}

export function parseRetryAfterSeconds(
  header: string | null,
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, Math.ceil((timestamp - Date.now()) / 1_000));
  }
  return undefined;
}

export async function parseErrorBody(
  response: Response,
): Promise<{ error?: string; reason?: string }> {
  try {
    const body = (await response.json()) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    const record = body as Record<string, unknown>;
    return {
      ...(typeof record.error === "string" ? { error: record.error } : {}),
      ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
    };
  } catch {
    return {};
  }
}

export function classifyTransportError(
  error: unknown,
  endpoint: string,
  callerSignal?: AbortSignal,
): ManagerRequestError {
  if (error instanceof ManagerRequestError) return error;
  const name = error instanceof Error ? error.name : "";
  if (
    !callerSignal?.aborted &&
    (name === "TimeoutError" || name === "AbortError")
  ) {
    return new ManagerRequestError("timeout", endpoint);
  }
  return new ManagerRequestError("network", endpoint);
}

export function fetchResponse(
  path: string,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(path, {
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([
      AbortSignal.timeout(9_000),
      ...(signal ? [signal] : []),
    ]),
  });
}

/** A poller and an on-demand read can share a result while consuming independent bodies. */
export async function read(
  path: string,
  signal?: AbortSignal,
  options?: { fresh?: boolean },
): Promise<Response> {
  if (options?.fresh) {
    await queries.cancelQueries({ queryKey: ["manager", path], exact: true });
    queries.removeQueries({ queryKey: ["manager", path], exact: true });
  }
  const snapshot = await queries.fetchQuery({
    queryKey: ["manager", path],
    queryFn: async ({ signal: querySignal }) => {
      const response = await fetchResponse(
        path,
        signal ? AbortSignal.any([querySignal, signal]) : querySignal,
      );
      return {
        body: response.body ? await response.arrayBuffer() : null,
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers],
      };
    },
  });
  return new Response(snapshot.body, snapshot);
}

export async function fetchJson<T>(
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetchResponse(path, signal);
  if (!response.ok) throw new Error("unavailable");
  return (await response.json()) as T;
}

export function readJson<T>(path: string): Promise<T> {
  return queries.fetchQuery({
    queryKey: ["manager-json", path],
    queryFn: ({ signal }) => fetchJson<T>(path, signal),
  });
}

export function usePoolSetup(canCreate: boolean) {
  return useQuery(
    {
      queryKey: ["settings", "setup"],
      enabled: canCreate,
      queryFn: ({ signal }) =>
        fetchJson<{
          regions: BunnyRegionChoice[] | null;
          buildkiteConfigured?: boolean;
          clusters: unknown[] | null;
        }>("/v1/setup/pool-options", signal),
      gcTime: 0,
    },
    queries,
  );
}

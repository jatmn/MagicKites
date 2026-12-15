import { providerErrorKind } from "../../../packages/providers/http.ts";

/**
 * `GET /v1/stream`: server-sent events carrying the caller's fleet snapshot
 * and recent activity every ten seconds. Each event uses the same scoped
 * response as the corresponding GET route. A stream ends after five minutes.
 */
export function createStreamRoute(options: {
  fleet: (request: Request) => Promise<Response>;
  activity?: (request: Request) => Promise<Response>;
  log?: (event: string, detail: Record<string, string | number>) => void;
  intervalMs?: number;
  lifetimeMs?: number;
}) {
  const intervalMs = options.intervalMs ?? 10_000;
  const lifetimeMs = options.lifetimeMs ?? 5 * 60_000;
  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "method-not-allowed" }, { status: 405, headers: { "Cache-Control": "private, no-store" } });
    }
    const url = new URL(request.url);
    const dedupe = url.searchParams.get("dedupe") === "1";
    const routed = (path: string) => new Request(new URL(path, request.url), { headers: request.headers, signal: request.signal });
    const snapshot = () => options.fleet(routed("/v1/fleet"));
    // Answer the first snapshot's failure directly, so a signed-out client gets a plain 401.
    const first = await snapshot();
    if (!first.ok) return first;

    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let ended: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let fetching = false;
    let fetchingActivity = false;
    let lastFleetHash: number | bigint | null = null;
    let lastActivityHash: number | bigint | null = null;
    const stop = () => {
      closed = true;
      clearInterval(timer);
      clearTimeout(ended);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // A snapshot can finish after the client left or the lifetime ended, so
        // nothing is written once the stream is closed, and a write never throws.
        const send = (event: string, data: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
          } catch {
            stop();
          }
        };
        const close = () => {
          if (closed) return;
          stop();
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        };
        const activityUnavailable = (detail: Record<string, string | number>) => {
          if (closed) return;
          options.log?.("activity-stream-unavailable", detail);
          send("activity-unavailable", "{}");
        };
        const publishActivity = async () => {
          if (!options.activity || closed || fetchingActivity) return;
          fetchingActivity = true;
          try {
            const response = await options.activity(routed("/v1/activity"));
            if (response.ok) {
              const body = await response.text();
              if (dedupe) {
                const hash = Bun.hash(body);
                if (hash === lastActivityHash) return;
                lastActivityHash = hash;
              }
              send("activity", body);
            } else if (response.status === 401 || response.status === 403) {
              send("end", JSON.stringify({ status: response.status }));
              close();
            } else activityUnavailable({ status: response.status });
          } catch (error) {
            activityUnavailable({ error: providerErrorKind(error) });
          } finally {
            fetchingActivity = false;
          }
        };
        const next = async () => {
          if (closed || fetching) return;
          fetching = true;
          try {
            const response = await snapshot().catch(() => null);
            const body = response?.ok ? await response.text().catch(() => null) : null;
            if (body === null) {
              // The session ended or the fleet is unavailable: stop and let the client decide.
              send("end", JSON.stringify({ status: response?.ok ? 503 : response?.status ?? 503 }));
              close();
              return;
            }
            if (dedupe) {
              const hash = Bun.hash(body);
              if (hash === lastFleetHash) {
                send("heartbeat", "{}");
              } else {
                lastFleetHash = hash;
                send("fleet", body);
              }
            } else {
              send("fleet", body);
            }
            void publishActivity();
          } finally {
            fetching = false;
          }
        };
        return first.text().then((body) => {
          // The client may have left while the first body was read.
          if (closed) return;
          if (dedupe) lastFleetHash = Bun.hash(body);
          send("fleet", body);
          void publishActivity();
          timer = setInterval(() => void next(), intervalMs);
          ended = setTimeout(() => {
            send("rollover", "{}");
            close();
          }, lifetimeMs);
          request.signal.addEventListener("abort", close);
        }, close);
      },
      cancel() {
        stop();
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "private, no-store", "X-Accel-Buffering": "no" },
    });
  };
}

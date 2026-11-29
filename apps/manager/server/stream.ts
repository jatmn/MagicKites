/**
 * `GET /v1/stream`: server-sent events carrying the caller's fleet snapshot
 * every ten seconds. Each event is the body `GET /v1/fleet` would return for
 * the same request, so authorization and pool scoping are the fleet route's
 * own. A stream ends after five minutes and the browser reconnects, which
 * re-checks the session. Whether the CDN endpoint passes events through
 * without buffering is a deployment-pilot check; the dashboard keeps polling
 * until it is confirmed.
 */
export function createStreamRoute(options: {
  fleet: (request: Request) => Promise<Response>;
  intervalMs?: number;
  lifetimeMs?: number;
}) {
  const intervalMs = options.intervalMs ?? 10_000;
  const lifetimeMs = options.lifetimeMs ?? 5 * 60_000;
  return async function handle(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "method-not-allowed" }, { status: 405, headers: { "Cache-Control": "private, no-store" } });
    }
    const snapshotUrl = new URL(request.url);
    snapshotUrl.pathname = "/v1/fleet";
    const snapshot = () => options.fleet(new Request(snapshotUrl, { headers: request.headers }));
    // Answer the first snapshot's failure directly, so a signed-out client gets a plain 401.
    const first = await snapshot();
    if (!first.ok) return first;

    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    let ended: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: string) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
        const close = () => {
          clearInterval(timer);
          clearTimeout(ended);
          try {
            controller.close();
          } catch {
            // Already closed.
          }
        };
        send("fleet", await first.text());
        timer = setInterval(async () => {
          const next = await snapshot().catch(() => null);
          if (!next?.ok) {
            // The session ended or the fleet is unavailable: stop and let the client decide.
            send("end", JSON.stringify({ status: next?.status ?? 503 }));
            close();
            return;
          }
          send("fleet", await next.text());
        }, intervalMs);
        ended = setTimeout(close, lifetimeMs);
        request.signal.addEventListener("abort", close);
      },
      cancel() {
        clearInterval(timer);
        clearTimeout(ended);
      },
    });
    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "private, no-store", "X-Accel-Buffering": "no" },
    });
  };
}

import { createHmac, timingSafeEqual } from "node:crypto";
import { RateLimiter } from "./app.ts";

/** A delivery can request observation. Its payload never supplies capacity or provider identifiers. */
export function queueWebhook(secret: string, now: () => number, wake: () => void) {
  let nextWake = 0;
  const seen = new Map<string, number>();
  const failures = new RateLimiter(30, 60_000, now);
  return async (request: Request, peer: string): Promise<Response> => {
    const reply = (status: number) => new Response(null, { status });
    if (request.method !== "POST") return reply(405);
    const limited = (seconds: number) => new Response(null, {
      status: 429, headers: { "Retry-After": String(seconds) },
    });
    const deny = () => {
      failures.hit(peer);
      return reply(401);
    };
    const wait = failures.blockedFor(peer);
    if (wait) return limited(wait);
    const match = /^timestamp=(\d{10}),\s*signature=([0-9a-f]{64})$/.exec(request.headers.get("x-buildkite-signature") ?? "");
    if (!match) return deny();
    // Bun caps the entire request at 64 KiB. Verify exactly the bytes Buildkite sent.
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 65_536) return reply(413);
    // Other requests from this peer may have exhausted the budget during the body read.
    const remaining = failures.blockedFor(peer);
    if (remaining) return limited(remaining);
    const time = now();
    const issued = Number(match[1]) * 1000;
    if (Math.abs(time - issued) > 300_000) return deny();
    const expected = createHmac("sha256", secret).update(match[1]! + ".").update(new Uint8Array(bytes)).digest();
    if (!timingSafeEqual(expected, Buffer.from(match[2]!, "hex"))) return deny();
    let event: unknown;
    try {
      event = JSON.parse(new TextDecoder().decode(bytes))?.event;
    } catch {
      return reply(400);
    }
    if (event !== "job.scheduled") return reply(204);
    for (const [key, expires] of seen) if (expires < time) seen.delete(key);
    if (seen.has(match[2]!)) return reply(204);
    if (seen.size >= 1024) seen.delete(seen.keys().next().value!);
    seen.set(match[2]!, issued + 300_000);
    if (time >= nextWake) {
      nextWake = time + 15_000;
      wake();
    }
    return reply(202);
  };
}

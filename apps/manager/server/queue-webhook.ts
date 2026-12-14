import { createHmac, timingSafeEqual } from "node:crypto";

/** A delivery can request observation. Its payload never supplies capacity or provider identifiers. */
export function queueWebhook(secret: string, now: () => number, wake: () => void) {
  let nextWake = 0;
  const seen = new Map<string, number>();
  return async (request: Request): Promise<Response> => {
    const reply = (status: number) => new Response(null, { status });
    if (request.method !== "POST") return reply(405);
    const match = /^timestamp=(\d{10}),\s*signature=([0-9a-f]{64})$/.exec(request.headers.get("x-buildkite-signature") ?? "");
    if (!match) return reply(401);
    // Bun caps the entire request at 64 KiB. Verify exactly the bytes Buildkite sent.
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 65_536) return reply(413);
    const time = now();
    const issued = Number(match[1]) * 1000;
    if (Math.abs(time - issued) > 300_000) return reply(401);
    const expected = createHmac("sha256", secret).update(match[1]! + ".").update(new Uint8Array(bytes)).digest();
    if (!timingSafeEqual(expected, Buffer.from(match[2]!, "hex"))) return reply(401);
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

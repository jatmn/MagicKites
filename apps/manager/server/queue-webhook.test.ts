import { test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import { queueWebhook } from "./queue-webhook.ts";

function delivery(id: number, key = "fixture", event = "job.scheduled") {
  const body = JSON.stringify({ event, id });
  const signature = createHmac("sha256", key).update("1800000000." + body).digest("hex");
  return new Request("https://example.test/v1/buildkite/events", {
    method: "POST", body, headers: { "X-Buildkite-Signature": "timestamp=1800000000,signature=" + signature },
  });
}

test("only fresh signed scheduling hints wake the manager and bursts coalesce", async () => {
  let now = 1_800_000_000_000;
  let wakes = 0;
  const handler = queueWebhook("fixture", () => now, () => wakes++);
  const send = (id: number, key?: string, event?: string) => handler(delivery(id, key, event), "peer");
  expect((await send(1, "wrong")).status).toBe(401);
  await send(1, "fixture", "job.started");
  expect(wakes).toBe(0);
  await send(1);
  await send(2);
  now += 16_000;
  await send(1);
  expect(wakes).toBe(1);
  await send(3);
  expect(wakes).toBe(2);
  now += 300_000;
  expect((await send(4)).status).toBe(401);
});

test("failed signatures throttle only the sending peer and expire after a minute", async () => {
  let now = 1_800_000_000_000;
  let wakes = 0;
  const handler = queueWebhook("fixture", () => now, () => wakes++);
  const send = (peer: string, key: string) => handler(delivery(1, key), peer);
  for (let i = 0; i < 30; i++) expect((await send("a", "wrong")).status).toBe(401);
  const limited = await send("a", "fixture");
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect(wakes).toBe(0);
  expect((await send("b", "fixture")).status).toBe(202);
  now += 60_000;
  expect((await send("a", "fixture")).status).toBe(204);
  expect(wakes).toBe(1);
});

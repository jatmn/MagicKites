import { test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import { queueWebhook } from "./queue-webhook.ts";

function delivery(id: number, key = "fixture", event = "job.scheduled") {
  const body = JSON.stringify({ event, id });
  const signature = createHmac("sha256", key)
    .update("1800000000." + body)
    .digest("hex");
  return new Request("https://example.test/v1/buildkite/events", {
    method: "POST",
    body,
    headers: {
      "X-Buildkite-Signature": "timestamp=1800000000,signature=" + signature,
    },
  });
}

test("only fresh signed scheduling hints wake the manager and bursts coalesce", async () => {
  let now = 1_800_000_000_000;
  let wakes = 0;
  const handler = queueWebhook(
    "fixture",
    () => now,
    () => wakes++,
  );
  const send = (id: number, key?: string, event?: string) =>
    handler(delivery(id, key, event), "peer");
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
  const handler = queueWebhook(
    "fixture",
    () => now,
    () => wakes++,
  );
  const send = (peer: string, key: string) => handler(delivery(1, key), peer);
  for (let i = 0; i < 30; i++)
    expect((await send("a", "wrong")).status).toBe(401);
  const limited = await send("a", "fixture");
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect(wakes).toBe(0);
  expect((await send("b", "fixture")).status).toBe(202);
  now += 60_000;
  expect((await send("a", "fixture")).status).toBe(204);
  expect(wakes).toBe(1);
});

test("job.finished wakes the manager, coalesces bursts, and dedupes replays", async () => {
  let now = 1_800_000_000_000;
  let wakes = 0;
  const handler = queueWebhook(
    "fixture",
    () => now,
    () => wakes++,
  );
  const send = (id: number, event = "job.finished") =>
    handler(delivery(id, "fixture", event), "peer");

  expect((await send(1)).status).toBe(202);
  expect(wakes).toBe(1);
  // Burst within 15s is accepted (202) without triggering another wake.
  now += 5_000;
  expect((await send(2)).status).toBe(202);
  expect(wakes).toBe(1);
  // Replaying an already-seen delivery returns 204 even after the throttle window expires.
  now += 15_000;
  expect((await send(1)).status).toBe(204);
  expect(wakes).toBe(1);
  // A fresh job.finished after 15s wakes again.
  expect((await send(3)).status).toBe(202);
  expect(wakes).toBe(2);
});

test("job.scheduled and job.finished maintain independent 15s throttle windows", async () => {
  let now = 1_800_000_000_000;
  let wakes = 0;
  const handler = queueWebhook(
    "fixture",
    () => now,
    () => wakes++,
  );
  const send = (id: number, event: string) =>
    handler(delivery(id, "fixture", event), "peer");

  expect((await send(1, "job.scheduled")).status).toBe(202);
  expect(wakes).toBe(1);
  // 5s later, job.finished still wakes immediately rather than being blocked by job.scheduled's throttle.
  now += 5_000;
  expect((await send(2, "job.finished")).status).toBe(202);
  expect(wakes).toBe(2);
  // Same-type events within their respective 15s windows coalesce.
  now += 5_000;
  expect((await send(3, "job.scheduled")).status).toBe(202);
  expect((await send(4, "job.finished")).status).toBe(202);
  expect(wakes).toBe(2);
  // At t+15s, job.scheduled's window has expired (opened at t=0) while job.finished's has not (opened at t+5s).
  now += 5_000;
  expect((await send(5, "job.scheduled")).status).toBe(202);
  expect(wakes).toBe(3);
  expect((await send(6, "job.finished")).status).toBe(202);
  expect(wakes).toBe(3);
  // At t+20s, job.finished's window expires and wakes again.
  now += 5_000;
  expect((await send(7, "job.finished")).status).toBe(202);
  expect(wakes).toBe(4);
});

test("ignores other Buildkite event types and rejects non-POST or malformed bodies", async () => {
  const now = 1_800_000_000_000;
  let wakes = 0;
  const handler = queueWebhook(
    "fixture",
    () => now,
    () => wakes++,
  );

  expect(
    (
      await handler(
        new Request("https://example.test/v1/buildkite/events", {
          method: "GET",
        }),
        "peer",
      )
    ).status,
  ).toBe(405);
  for (const event of [
    "job.started",
    "job.activated",
    "build.scheduled",
    "build.finished",
    "agent.connected",
  ]) {
    expect((await handler(delivery(1, "fixture", event), "peer")).status).toBe(
      204,
    );
  }
  const badBody = "{not-json";
  const badSig = createHmac("sha256", "fixture")
    .update("1800000000." + badBody)
    .digest("hex");
  const badRequest = new Request("https://example.test/v1/buildkite/events", {
    method: "POST",
    body: badBody,
    headers: {
      "X-Buildkite-Signature": "timestamp=1800000000,signature=" + badSig,
    },
  });
  expect((await handler(badRequest, "peer")).status).toBe(400);
  expect(wakes).toBe(0);
});

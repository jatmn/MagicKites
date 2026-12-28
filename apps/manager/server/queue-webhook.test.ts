import { test, expect } from "bun:test";
import { createHmac } from "node:crypto";
import { queueWebhook } from "./queue-webhook.ts";

const url = "https://example.test/v1/buildkite/events";

function signedPost(body: string, key: string) {
  const signature = createHmac("sha256", key)
    .update("1800000000." + body)
    .digest("hex");
  return new Request(url, {
    method: "POST",
    body,
    headers: {
      "X-Buildkite-Signature": "timestamp=1800000000,signature=" + signature,
    },
  });
}

function delivery(id: number, key = "fixture", event = "job.scheduled") {
  return signedPost(JSON.stringify({ event, id }), key);
}

function fixture() {
  const state = { now: 1_800_000_000_000, wakes: 0 };
  const handler = queueWebhook(
    "fixture",
    () => state.now,
    () => state.wakes++,
  );
  return { handler, state };
}

test("only fresh signed scheduling hints wake the manager and bursts coalesce", async () => {
  const { handler, state } = fixture();
  const send = (id: number, key?: string, event?: string) =>
    handler(delivery(id, key, event), "peer");
  expect((await send(1, "wrong")).status).toBe(401);
  await send(1, "fixture", "job.started");
  expect(state.wakes).toBe(0);
  await send(1);
  await send(2);
  state.now += 16_000;
  await send(1);
  expect(state.wakes).toBe(1);
  await send(3);
  expect(state.wakes).toBe(2);
  state.now += 300_000;
  expect((await send(4)).status).toBe(401);
});

test("failed signatures throttle only the sending peer and expire after a minute", async () => {
  const { handler, state } = fixture();
  const send = (peer: string, key: string) => handler(delivery(1, key), peer);
  for (let i = 0; i < 30; i++)
    expect((await send("a", "wrong")).status).toBe(401);
  const limited = await send("a", "fixture");
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect(state.wakes).toBe(0);
  expect((await send("b", "fixture")).status).toBe(202);
  state.now += 60_000;
  expect((await send("a", "fixture")).status).toBe(204);
  expect(state.wakes).toBe(1);
});

test("job.scheduled and job.finished maintain independent 15s throttle windows", async () => {
  const { handler, state } = fixture();
  const send = (id: number, event: string) =>
    handler(delivery(id, "fixture", event), "peer");

  expect((await send(1, "job.scheduled")).status).toBe(202);
  expect(state.wakes).toBe(1);
  // 5s later, job.finished still wakes immediately rather than being blocked by job.scheduled's throttle.
  state.now += 5_000;
  expect((await send(2, "job.finished")).status).toBe(202);
  expect(state.wakes).toBe(2);
  // Same-type events within their respective 15s windows coalesce.
  state.now += 5_000;
  expect((await send(3, "job.scheduled")).status).toBe(202);
  expect((await send(4, "job.finished")).status).toBe(202);
  expect(state.wakes).toBe(2);
  // At t+15s, job.scheduled's window has expired (opened at t=0) while job.finished's has not (opened at t+5s).
  state.now += 5_000;
  expect((await send(5, "job.scheduled")).status).toBe(202);
  expect(state.wakes).toBe(3);
  expect((await send(6, "job.finished")).status).toBe(202);
  expect(state.wakes).toBe(3);
  // At t+20s, job.finished's window expires and wakes again.
  state.now += 5_000;
  expect((await send(7, "job.finished")).status).toBe(202);
  expect(state.wakes).toBe(4);
});

test("ignores other Buildkite event types and rejects non-POST or malformed bodies", async () => {
  const { handler, state } = fixture();

  const get = new Request(url, { method: "GET" });
  expect((await handler(get, "peer")).status).toBe(405);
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
  const badRequest = signedPost("{not-json", "fixture");
  expect((await handler(badRequest, "peer")).status).toBe(400);
  expect(state.wakes).toBe(0);
});

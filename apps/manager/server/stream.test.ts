import { expect, test } from "bun:test";
import { createStreamRoute } from "./stream.ts";

function slowFleet() {
  let calls = 0;
  const pending: Array<() => void> = [];
  return {
    get calls() { return calls; },
    release() { for (const resolve of pending.splice(0)) resolve(); },
    fleet: async () => {
      calls++;
      if (calls > 1) await new Promise<void>((resolve) => pending.push(resolve));
      return Response.json({ pools: [] });
    },
  };
}

const unhandled: unknown[] = [];
process.on("unhandledRejection", (error) => unhandled.push(error));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a snapshot that finishes after the client left writes nothing and raises nothing", async () => {
  const source = slowFleet();
  const route = createStreamRoute({ fleet: source.fleet, intervalMs: 5 });
  const response = await route(new Request("https://ci-admin.example.test/v1/stream"));
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("event: fleet\n");
  await settle();
  // A snapshot is in flight; ticks don't start another one.
  expect(source.calls).toBe(2);
  await reader.cancel();
  source.release();
  await settle();
  expect(unhandled).toEqual([]);
});

test("the lifetime ending during a snapshot closes the stream without an error", async () => {
  const source = slowFleet();
  const route = createStreamRoute({ fleet: source.fleet, intervalMs: 5, lifetimeMs: 15 });
  const response = await route(new Request("https://ci-admin.example.test/v1/stream"));
  const reader = response.body!.getReader();
  await reader.read();
  await settle();
  source.release();
  await settle();
  expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("event: rollover\n");
  expect((await reader.read()).done).toBe(true);
  expect(unhandled).toEqual([]);
});

test("dedupe=1 emits a lightweight heartbeat when the fleet snapshot has not changed", async () => {
  let version = 1;
  const route = createStreamRoute({
    fleet: async () => Response.json({ pools: [], version }),
    intervalMs: 10,
    lifetimeMs: 500,
  });
  const response = await route(new Request("https://ci-admin.example.test/v1/stream?dedupe=1"));
  const reader = response.body!.getReader();
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  try {
    expect(await next()).toStartWith("event: fleet\n");
    expect(await next()).toBe("event: heartbeat\ndata: {}\n\n");
    version = 2;
    const updated = await next();
    expect(updated).toStartWith("event: fleet\n");
    expect(updated).toContain('"version":2');
  } finally {
    await reader.cancel();
  }
});

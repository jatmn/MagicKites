import { expect, test } from "bun:test";
import { createStreamRoute } from "./stream.ts";

function slowFleet() {
  let calls = 0;
  const pending: Array<() => void> = [];
  return {
    get calls() {
      return calls;
    },
    release() {
      for (const resolve of pending.splice(0)) resolve();
    },
    fleet: async () => {
      calls++;
      if (calls > 1)
        await new Promise<void>((resolve) => pending.push(resolve));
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
  const response = await route(
    new Request("https://ci-admin.example.test/v1/stream"),
  );
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toStartWith(
    "event: fleet\n",
  );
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
  const route = createStreamRoute({
    fleet: source.fleet,
    intervalMs: 5,
    lifetimeMs: 15,
  });
  const response = await route(
    new Request("https://ci-admin.example.test/v1/stream"),
  );
  const reader = response.body!.getReader();
  await reader.read();
  await settle();
  source.release();
  await settle();
  expect(new TextDecoder().decode((await reader.read()).value)).toStartWith(
    "event: rollover\n",
  );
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
  const response = await route(
    new Request("https://ci-admin.example.test/v1/stream?dedupe=1"),
  );
  const reader = response.body!.getReader();
  const next = async () =>
    new TextDecoder().decode((await reader.read()).value);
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

test("streams deduped alerts frames alongside fleet and activity", async () => {
  let alertCount = 1;
  const route = createStreamRoute({
    fleet: async () => Response.json({ pools: [] }),
    activity: async () => Response.json({ activity: [] }),
    alerts: async () =>
      Response.json({
        alerts: Array.from({ length: alertCount }, (_, i) => ({
          kind: `a-${i}`,
        })),
      }),
    intervalMs: 15,
    lifetimeMs: 500,
  });
  const response = await route(
    new Request("https://ci-admin.example.test/v1/stream?dedupe=1"),
  );
  const reader = response.body!.getReader();
  const decode = new TextDecoder();
  const readEvent = async () => {
    const chunk = await reader.read();
    return decode.decode(chunk.value);
  };
  try {
    const initial = [await readEvent(), await readEvent(), await readEvent()];
    expect(initial.some((e) => e.startsWith("event: fleet\n"))).toBe(true);
    expect(initial.some((e) => e.startsWith("event: activity\n"))).toBe(true);
    expect(
      initial.some(
        (e) => e.startsWith("event: alerts\n") && e.includes('"a-0"'),
      ),
    ).toBe(true);

    // Unchanged tick emits heartbeat and skips duplicate activity/alerts frames.
    expect(await readEvent()).toBe("event: heartbeat\ndata: {}\n\n");

    // Changing alerts emits a new alerts frame on the next tick.
    alertCount = 2;
    const events: string[] = [];
    for (
      let i = 0;
      i < 3 && !events.some((e) => e.startsWith("event: alerts\n"));
      i++
    ) {
      events.push(await readEvent());
    }
    expect(
      events.some(
        (e) => e.startsWith("event: alerts\n") && e.includes('"a-1"'),
      ),
    ).toBe(true);
  } finally {
    await reader.cancel();
  }
});

test("dedupe resends identical alerts after an unavailable frame", async () => {
  let reads = 0;
  const route = createStreamRoute({
    fleet: async () => Response.json({ pools: [] }),
    alerts: async () =>
      ++reads === 2
        ? new Response(null, { status: 503 })
        : Response.json({ alerts: [] }),
    intervalMs: 10,
    lifetimeMs: 500,
  });
  const response = await route(
    new Request("https://example.org/v1/stream?dedupe=1"),
  );
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing stream");
  try {
    const frames = await Promise.all(
      Array.from({ length: 6 }, () => reader.read()),
    );
    const events = frames.map(
      (frame) => new TextDecoder().decode(frame.value).split("\n")[0],
    );
    expect(
      events.filter((event) => event?.startsWith("event: alerts")),
    ).toEqual(["event: alerts", "event: alerts-unavailable", "event: alerts"]);
  } finally {
    await reader.cancel();
  }
});

test("skipInitial=1 authorizes without calling fleet up front, sends initial alerts/activity, and cleans up abort listeners", async () => {
  let fleetCalls = 0;
  let authCalls = 0;
  const route = createStreamRoute({
    fleet: async () => {
      fleetCalls++;
      return Response.json({ pools: [], call: fleetCalls });
    },
    alerts: async () => Response.json({ alerts: [{ kind: "heartbeat-late" }] }),
    authorize: async (req) => {
      authCalls++;
      return req.headers.get("x-ok") === "1"
        ? null
        : Response.json({ error: "authentication-required" }, { status: 401 });
    },
    intervalMs: 40,
    lifetimeMs: 500,
  });

  // Unauthenticated skipInitial=1 still returns 401 without calling fleet.
  const denied = await route(
    new Request(
      "https://ci-admin.example.test/v1/stream?dedupe=1&skipInitial=1",
    ),
  );
  expect(denied.status).toBe(401);
  expect(fleetCalls).toBe(0);
  expect(authCalls).toBe(1);

  const ac = new AbortController();
  let removed = 0;
  const origRemove = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    opts?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort") removed++;
    return origRemove(type, listener, opts);
  }) as typeof ac.signal.removeEventListener;

  const ok = await route(
    new Request(
      "https://ci-admin.example.test/v1/stream?dedupe=1&skipInitial=1",
      {
        headers: { "x-ok": "1" },
        signal: ac.signal,
      },
    ),
  );
  expect(ok.status).toBe(200);
  const reader = ok.body!.getReader();
  const firstFrame = new TextDecoder().decode((await reader.read()).value);
  expect(firstFrame).toStartWith("event: alerts\n");
  expect(fleetCalls).toBe(0);

  // First interval tick fetches fleet once.
  const secondFrame = new TextDecoder().decode((await reader.read()).value);
  expect(secondFrame).toStartWith("event: fleet\n");
  expect(fleetCalls).toBe(1);

  await reader.cancel();
  expect(removed).toBeGreaterThanOrEqual(1);
});

test("skipInitial=1 without an authorize callback still awaits fleet snapshot and rejects unauthorized callers", async () => {
  let fleetCalls = 0;
  const route = createStreamRoute({
    fleet: async () => {
      fleetCalls++;
      return Response.json(
        { error: "authentication-required" },
        { status: 401 },
      );
    },
    intervalMs: 40,
  });

  const denied = await route(
    new Request(
      "https://ci-admin.example.test/v1/stream?dedupe=1&skipInitial=1",
    ),
  );
  expect(denied.status).toBe(401);
  expect(fleetCalls).toBe(1);
});

test("stream emits updated alerts frame with decremented openCount after alert acknowledge or dismiss", async () => {
  let state: "open" | "acknowledged" | "dismissed" = "open";
  const route = createStreamRoute({
    fleet: async () => Response.json({ pools: [] }),
    alerts: async () =>
      Response.json({
        alerts:
          state === "dismissed"
            ? []
            : [
                {
                  key: "pod-failing:pool-a:pod-1",
                  kind: "pod-failing",
                  severity: "critical",
                  status: state,
                  message: "Pod failed.",
                },
              ],
        resolved: [],
        openCount: state === "open" ? 1 : 0,
        criticalOpenCount: state === "open" ? 1 : 0,
        counts: {
          open: state === "open" ? 1 : 0,
          acknowledged: state === "acknowledged" ? 1 : 0,
          resolved: 0,
          info: 0,
        },
      }),
    intervalMs: 15,
    lifetimeMs: 500,
  });
  const response = await route(
    new Request("https://ci-admin.example.test/v1/stream?dedupe=1"),
  );
  const reader = response.body!.getReader();
  const decode = new TextDecoder();
  const readEvent = async () => decode.decode((await reader.read()).value);
  try {
    const initial = [await readEvent(), await readEvent()];
    const firstAlerts = initial.find((frame) =>
      frame.startsWith("event: alerts\n"),
    );
    expect(firstAlerts).toContain('"openCount":1');

    // Acknowledging emits a new deduped alerts frame with openCount 0.
    state = "acknowledged";
    let ackFrame: string | undefined;
    for (let i = 0; i < 4 && !ackFrame; i++) {
      const frame = await readEvent();
      if (frame.startsWith("event: alerts\n")) ackFrame = frame;
    }
    expect(ackFrame).toContain('"status":"acknowledged"');
    expect(ackFrame).toContain('"openCount":0');

    // Dismissing emits a new alerts frame removing the alert.
    state = "dismissed";
    let dismissFrame: string | undefined;
    for (let i = 0; i < 4 && !dismissFrame; i++) {
      const frame = await readEvent();
      if (frame.startsWith("event: alerts\n")) dismissFrame = frame;
    }
    expect(dismissFrame).toContain('"alerts":[]');
    expect(dismissFrame).toContain('"openCount":0');
  } finally {
    await reader.cancel();
  }
});

import { expect, mock, test } from "bun:test";
import { onlineManager } from "@tanstack/react-query";
import { fetchResponse, queries, read, resetQueries } from "./queries.ts";

test("dashboard reads can fail and settle while the browser reports offline", async () => {
  const previousFetch = globalThis.fetch;
  const previousOnline = onlineManager.isOnline();
  const offline = new TypeError("Network unavailable");
  const fetch = mock(async () => {
    throw offline;
  });
  globalThis.fetch = Object.assign(fetch, {
    preconnect: previousFetch.preconnect,
  });
  onlineManager.setOnline(false);
  const result = read("/v1/session").catch((error: unknown) => error);

  try {
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await result).toBe(offline);
  } finally {
    resetQueries();
    onlineManager.setOnline(previousOnline);
    globalThis.fetch = previousFetch;
  }
});

test("fetchResponse reads directly without caching raw responses in QueryClient", async () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  const fetchMock = mock(async () => Response.json({ call: ++calls }));
  globalThis.fetch = Object.assign(fetchMock, {
    preconnect: previousFetch.preconnect,
  });
  try {
    const first = await (await fetchResponse("/v1/operations/op-1")).json();
    const second = await (await fetchResponse("/v1/operations/op-1")).json();
    expect(first).toEqual({ call: 1 });
    expect(second).toEqual({ call: 2 });
    expect(
      queries
        .getQueryCache()
        .findAll({ queryKey: ["manager", "/v1/operations/op-1"] }),
    ).toHaveLength(0);
  } finally {
    resetQueries();
    globalThis.fetch = previousFetch;
  }
});

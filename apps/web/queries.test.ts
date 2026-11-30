import { expect, mock, test } from "bun:test";
import { onlineManager } from "@tanstack/react-query";
import { read, resetQueries } from "./queries.ts";

test("dashboard reads can fail and settle while the browser reports offline", async () => {
  const previousFetch = globalThis.fetch;
  const previousOnline = onlineManager.isOnline();
  const offline = new TypeError("Network unavailable");
  const fetch = mock(async () => { throw offline; });
  globalThis.fetch = Object.assign(fetch, { preconnect: previousFetch.preconnect });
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

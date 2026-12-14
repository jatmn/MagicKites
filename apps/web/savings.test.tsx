import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { queries } from "./queries.ts";
import { RunnerSizing } from "./savings.tsx";

const queryKey = ["savings", "/v1/analytics?range=7d&group=runner&metrics=cpuPeak,ramPeak&pool=pool-a"];
const empty = { reports: {}, seriesLimited: [], events: [], moreEvents: false };
const render = (runners: [] | null) => renderToStaticMarkup(<RunnerSizing poolId="pool-a" runners={runners} />);

afterEach(() => {
  queries.removeQueries({ queryKey, exact: true });
});

test("only an observed pool mounts the sizing query, even when the runner list is empty", () => {
  const paused = render(null);
  expect(paused).toContain("current runner list is unavailable");
  expect(paused).not.toContain("Insufficient");
  expect(queries.getQueryState(queryKey)).toBeUndefined();

  expect(render([])).toContain("Reading runner peaks");
  expect(queries.getQueryState(queryKey)).toBeDefined();
  queries.setQueryData(queryKey, empty);
  const observed = render([]);
  expect(observed).toContain("Insufficient CPU samples");
  expect(observed).toContain("Insufficient memory samples");
  expect(observed).not.toContain("retired runners");
});

test("historical peaks and retry are available only while the pool is observed", async () => {
  const points = Array.from({ length: 6 }, (_, at) => ({ at, value: 1, samples: 1 }));
  const cpuPeak = {
    from: 0, to: 6, width: 1, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "retired", label: "Retired runner", points }],
  };
  queries.setQueryData(queryKey, { ...empty, reports: { cpuPeak } });
  // Keep the failed refresh cached until the server render, which has no mounted observers.
  await expect(queries.fetchQuery({
    queryKey, gcTime: Infinity, queryFn: async () => { throw new Error("offline"); },
  })).rejects.toThrow("offline");

  const paused = render(null);
  expect(paused).toContain("current runner list is unavailable");
  expect(paused).not.toContain("CPU peaked");
  expect(paused).not.toContain("Retry");
  const observed = render([]);
  expect(observed).toContain("Retry");
  expect(observed).toContain("peaks from retired runners");
  expect(observed).toContain("CPU peaked at 1000 mCPU");
  expect(observed).toContain("Insufficient memory samples");
});

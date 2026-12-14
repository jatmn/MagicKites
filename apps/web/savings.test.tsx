import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunnerSizing } from "./savings.tsx";

test("sizing distinguishes an unavailable runner list from an observed empty pool", () => {
  const points = Array.from({ length: 6 }, (_, at) => ({ at, value: 1, samples: 1 }));
  const cpuPeak = {
    from: 0, to: 6, width: 1, rateCardMissing: false, previous: null, events: [], moreEvents: false,
    current: [{ id: "retired", label: "Retired runner", points }],
  };
  const report = { reports: { cpuPeak }, seriesLimited: [], events: [], moreEvents: false };
  for (const data of [undefined, report]) {
    const paused = renderToStaticMarkup(<RunnerSizing runners={null} pending={!data} report={data} />);
    expect(paused).toContain("current runner list is unavailable");
    expect(paused).not.toContain("CPU peaked");
    expect(paused).not.toContain("Insufficient");
  }
  const observed = renderToStaticMarkup(<RunnerSizing runners={[]} pending={false} report={report} />);
  expect(observed).toContain("CPU peaked at 1000 mCPU");
  expect(observed).toContain("Insufficient memory samples");
});

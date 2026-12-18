import { expect, test } from "bun:test";
import {
  formatChartTooltip,
  formatDisplaySizeLabel,
  formatDollars,
  formatDollarsPrecise,
  formatHours,
  formatMicrodollars,
  formatMicrodollarsPrecise,
  formatMinutes,
  formatTransferGb,
  formatUsage,
  bytes,
  cores,
  formatWaitSeconds,
} from "./format.ts";

test("currency amounts show exactly two decimals with a $ sign and < $0.01 below one cent", () => {
  expect(formatDollars(0)).toBe("$0.00");
  expect(formatDollars(0.5)).toBe("$0.50");
  expect(formatDollars(0.576622)).toBe("$0.58");
  expect(formatDollars(1234.567)).toBe("$1,234.57");
  expect(formatDollars(0.01)).toBe("$0.01");
  expect(formatDollars(0.009999)).toBe("< $0.01");
  expect(formatDollars(0.000607)).toBe("< $0.01");
  expect(formatDollars(-0.000607)).toBe("−< $0.01");
  expect(formatDollars(-2)).toBe("−$2.00");
  expect(formatDollars(Number.NaN)).toBe("—");
  expect(formatMicrodollars(576_622)).toBe("$0.58");
  expect(formatMicrodollars(607)).toBe("< $0.01");
  expect(formatMicrodollars(50_000_000)).toBe("$50.00");
  // A total rounds once from the precise sum, not from rounded rows.
  const rows = [4_400, 4_400, 4_400];
  expect(rows.map(formatMicrodollars)).toEqual([
    "< $0.01",
    "< $0.01",
    "< $0.01",
  ]);
  expect(formatMicrodollars(rows.reduce((sum, row) => sum + row, 0))).toBe(
    "$0.01",
  );
});

test("unit prices keep up to six decimals", () => {
  expect(formatMicrodollarsPrecise(313)).toBe("$0.000313");
  expect(formatMicrodollarsPrecise(45_000)).toBe("$0.045");
  expect(formatMicrodollarsPrecise(20_000)).toBe("$0.02");
  expect(formatMicrodollarsPrecise(-15_000)).toBe("−$0.015");
  expect(formatDollarsPrecise(0.0000004)).toBe("< $0.000001");
  expect(formatDollarsPrecise(0)).toBe("$0.00");
});

test("hours, minutes and waits use h, min and s with at most two decimals", () => {
  expect(formatHours(0)).toBe("0 h");
  expect(formatHours(12.5)).toBe("12.5 h");
  expect(formatHours(0.123456)).toBe("0.12 h");
  expect(formatHours(1234.567)).toBe("1,234.57 h");
  expect(formatMinutes(42)).toBe("42 min");
  expect(formatMinutes(42.25)).toBe("42.3 min");
  expect(formatMinutes(0.04)).toBe("< 0.1 min");
  expect(formatMinutes(0)).toBe("0 min");
  expect(formatHours(0.001)).toBe("< 0.01 h");
  expect(formatHours(0.005)).toBe("0.01 h");
  expect(formatWaitSeconds(463)).toBe("7 min 43 s");
  expect(formatWaitSeconds(4020)).toBe("1 h 7 min");
});

test("runner size labels display in one canonical format", () => {
  expect(formatDisplaySizeLabel("Custom · 1 vCPU / 1 GiB")).toBe(
    "Custom · 1 core / 1 GB",
  );
  expect(formatDisplaySizeLabel("Custom · 1 core / 1 GB")).toBe(
    "Custom · 1 core / 1 GB",
  );
  expect(formatDisplaySizeLabel("Standard · 2 vCPU / 8 GiB")).toBe(
    "Standard · 2 cores / 8 GB",
  );
  expect(formatDisplaySizeLabel("Custom · 2 cores / 2 GB")).toBe(
    "Compact · 2 cores / 2 GB",
  );
  expect(formatDisplaySizeLabel("Custom · 1200 MiB (1.2 GiB)")).toBe(
    "Custom · 1200 MB (1.2 GB)",
  );
  expect(formatDisplaySizeLabel("Unknown")).toBe("—");
  expect(formatDisplaySizeLabel(null)).toBe("—");
  expect(formatDisplaySizeLabel("Bunny maximum")).toBe("Bunny maximum");
});

const formatValue = (value: number) => String(value);

test("chart tooltips show each time range once above compact series rows", () => {
  const clock = new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const at = Date.UTC(2026, 11, 17, 10, 0);
  const to = at + 300_000;
  const row = (name: string, value: number, marker = "{marker0|}") => ({
    marker,
    name,
    value,
    at,
    to,
  });

  expect(
    formatChartTooltip(
      [
        row("Standard", 3, "{marker0|}"),
        row("Slim", 0, "{marker1|}"),
        row("Large {x|}", 1, "{marker2|}"),
        row("XL", 0, "{marker3|}"),
      ],
      { clock, formatValue },
    ),
  ).toBe(
    [
      "Dec 17, 2026, 10:00 – 10:05 AM",
      "{marker0|}Standard  3",
      "{marker2|}Large x|  1",
      "2 more at 0",
    ].join("\n"),
  );

  // When every series is zero, the rows stay visible.
  expect(
    formatChartTooltip([row("Standard", 0), row("Slim", 0)], {
      clock,
      formatValue,
    }),
  ).toBe(
    [
      "Dec 17, 2026, 10:00 – 10:05 AM",
      "{marker0|}Standard  0",
      "{marker0|}Slim  0",
    ].join("\n"),
  );

  // A previous-period row and a resampled source each get their own header once.
  const previousAt = at - 86_400_000;
  expect(
    formatChartTooltip(
      [
        row("Standard", 2),
        {
          ...row("Standard (previous period)", 1),
          at: previousAt,
          to: previousAt + 300_000,
          sourceFrom: previousAt - 60_000,
          sourceTo: previousAt + 300_000,
        },
      ],
      { clock, formatValue },
    ),
  ).toBe(
    [
      "Dec 17, 2026, 10:00 – 10:05 AM",
      "{marker0|}Standard  2",
      "",
      "Dec 16, 2026, 10:00 – 10:05 AM · source Dec 16, 2026, 9:59 – 10:05 AM",
      "{marker0|}Standard (previous period)  1",
    ].join("\n"),
  );
});

test("usage against a limit states both sides and the share, never only a percentage", () => {
  expect(formatUsage(39.9 * 2 ** 20, 2 ** 30, bytes)).toBe(
    "39.9 MB / 1 GB · 3.9%",
  );
  expect(formatUsage(0.5, 1.25, cores)).toBe("0.5 cores / 1.25 cores · 40%");
  expect(formatUsage(null, 2, cores)).toBe("— / 2 cores");
  expect(formatUsage(1, null, cores)).toBe("1 core");
  expect(formatUsage(1, 0, cores)).toBe("1 core / 0 cores");
});

test("network transfer volumes use decimal KB, MB and GB", () => {
  expect(formatTransferGb(0)).toBe("0 MB");
  expect(formatTransferGb(0.0125)).toBe("12.5 MB");
  expect(formatTransferGb(1.25)).toBe("1.25 GB");
});

import { EmptyState } from "./ui/empty-state.tsx";
import {
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  type BarSeriesOption,
  type LineSeriesOption,
  type PieSeriesOption,
  type ScatterSeriesOption,
} from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  ToolboxComponent,
  TooltipComponent,
  type DataZoomComponentOption,
  type GridComponentOption,
  type LegendComponentOption,
  type ToolboxComponentOption,
  type TooltipComponentOption,
} from "echarts/components";
import {
  connect,
  disconnect,
  init,
  use,
  type ComposeOption,
  type EChartsType,
} from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef, useState } from "react";
import type {
  AnalyticsEvent,
  AnalyticsResponse,
} from "../../packages/metrics/analytics.ts";
import {
  describeEventKind,
  describeOperationAction,
} from "./activity-model.ts";
import { analyticsMetaLabels, displayUnit } from "./analytics-labels.ts";
import { analyticsEventHref } from "./dashboard-navigation.ts";
import {
  analyticsDate,
  analyticsNumber,
  hasMeasurements,
} from "./analytics-model.ts";
import { IconButton } from "./ui/icon-button.tsx";

export { analyticsDate, analyticsNumber };

use([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  ToolboxComponent,
  TooltipComponent,
  CanvasRenderer,
]);
type Options = ComposeOption<
  | BarSeriesOption
  | LineSeriesOption
  | ScatterSeriesOption
  | DataZoomComponentOption
  | GridComponentOption
  | LegendComponentOption
  | ToolboxComponentOption
  | TooltipComponentOption
>;
type DonutOptions = ComposeOption<PieSeriesOption | TooltipComponentOption>;

const preciseDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});
const timeOnlyTick = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});
const dayTimeTick = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const dateOnlyTick = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const compactAxisNum = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 2,
});
const dollarCompact = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});
const dollarFine = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 3,
});

const lightSeriesFallback = [
  "#0a6e4c",
  "#1d58c4",
  "#a84c08",
  "#a32d6b",
  "#6f5c08",
  "#5e3ec2",
  "#0d6b85",
  "#b8293d",
];
const darkSeriesFallback = [
  "#5ee3b3",
  "#8cb8ff",
  "#ffb366",
  "#ff99cc",
  "#ebd367",
  "#c4a6ff",
  "#6bd1ee",
  "#ff8f9e",
];

export type AnalyticsChartVariant = "full" | "spark";

export interface ChartPalette {
  text: string;
  ink: string;
  paper: string;
  surface?: string;
  border: string;
  fieldBorder: string;
  brush: string;
  series: string[];
  events: Record<AnalyticsEvent["kind"], string>;
}

// Single shared theme subscription for all mounted charts.
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;
let colorSchemeQuery: MediaQueryList | null = null;
const notifyTheme = () => {
  for (const listener of themeListeners) listener();
};

function subscribeTheme(listener: () => void): () => void {
  if (themeListeners.size === 0 && typeof document !== "undefined") {
    themeObserver = new MutationObserver(notifyTheme);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    if (typeof matchMedia === "function") {
      colorSchemeQuery = matchMedia("(prefers-color-scheme: dark)");
      colorSchemeQuery.addEventListener("change", notifyTheme);
    }
  }
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0) {
      themeObserver?.disconnect();
      themeObserver = null;
      colorSchemeQuery?.removeEventListener("change", notifyTheme);
      colorSchemeQuery = null;
    }
  };
}

// Refcount ECharts link groups so disconnect(group) runs when the last chart unmounts.
const linkGroupRefs = new Map<string, number>();

function retainLinkGroup(group: string): () => void {
  linkGroupRefs.set(group, (linkGroupRefs.get(group) ?? 0) + 1);
  connect(group);
  return () => {
    const next = (linkGroupRefs.get(group) ?? 1) - 1;
    if (next <= 0) {
      linkGroupRefs.delete(group);
      disconnect(group);
    } else {
      linkGroupRefs.set(group, next);
    }
  };
}

function isDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const explicit = document.documentElement.getAttribute("data-theme");
  if (explicit === "dark") return true;
  if (explicit === "light") return false;
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-color-scheme: dark)").matches
  );
}

function resolveCssColor(raw: string, dark: boolean, fallback: string): string {
  const value = raw.trim();
  if (!value) return fallback;
  const match = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/.exec(value);
  if (match) return (dark ? match[2]! : match[1]!).trim();
  return value.startsWith("var(") ? fallback : value;
}

function resolveChartPalette(host: HTMLElement): ChartPalette {
  const dark = isDarkTheme();
  const style = getComputedStyle(host);
  const rootStyle = getComputedStyle(document.documentElement);
  const readVar = (name: string, fallback: string) =>
    resolveCssColor(
      style.getPropertyValue(name) || rootStyle.getPropertyValue(name),
      dark,
      fallback,
    );
  const fallbackSeries = dark ? darkSeriesFallback : lightSeriesFallback;
  const series = fallbackSeries.map((fallback, index) =>
    readVar(`--analytics-series-${index + 1}`, fallback),
  );
  const muted = readVar("--muted", dark ? "#b9c0ca" : "#43536a");
  return {
    text: resolveCssColor(style.color, dark, muted),
    ink: readVar("--ink", dark ? "#edf0f4" : "#101b2e"),
    paper: readVar("--paper", dark ? "#2a2e34" : "#ffffff"),
    surface: readVar("--surface", dark ? "#3b4048" : "#e6ecf5"),
    border: readVar("--border", dark ? "#454b54" : "#c1ccda"),
    fieldBorder: readVar("--field-border", dark ? "#8b949e" : "#52627a"),
    brush: readVar("--analytics-brush", dark ? "#60a5fa44" : "#2563eb38"),
    series,
    events: {
      scale: series[6]!,
      upgrade: series[5]!,
      pause: series[2]!,
      drain: muted,
      error: series[7]!,
    },
  };
}

/**
 * Compute visible x-axis bounds: defaults to auto-fitting from the earliest measured
 * timestamp (with a small leading margin) clamped to [data.from, data.to], unless
 * `fullRange` is explicitly requested.
 */
export function computeChartXRange(
  data: AnalyticsResponse,
  fullRange: boolean,
): { min: number; max: number } {
  if (fullRange || data.to <= data.from)
    return { min: data.from, max: data.to };
  let earliest = Number.POSITIVE_INFINITY;
  const shift = data.previous ? data.from - data.previous.from : 0;
  for (const series of data.current) {
    for (const point of series.points) {
      if (point.value !== null) {
        const at = Math.max(point.at, data.from);
        if (at < earliest) earliest = at;
      }
    }
  }
  if (data.previous) {
    for (const series of data.previous.series) {
      for (const point of series.points) {
        if (point.value !== null) {
          const at = Math.max(point.at, data.previous.from) + shift;
          if (at < earliest) earliest = at;
        }
      }
    }
  }
  if (!Number.isFinite(earliest)) {
    for (const event of data.events) {
      if (event.at >= data.from && event.at <= data.to && event.at < earliest)
        earliest = event.at;
    }
  }
  if (!Number.isFinite(earliest) || earliest <= data.from)
    return { min: data.from, max: data.to };
  const clamped = Math.min(earliest, data.to);
  const span = Math.max(data.width, data.to - clamped);
  const pad = Math.max(data.width, Math.round(span * 0.05));
  const min = Math.max(
    data.from,
    Math.min(clamped - pad, data.to - Math.max(data.width, 1)),
  );
  return { min, max: data.to };
}

export function formatAdaptiveYAxisTick(
  value: number,
  unit: string,
  maxValue: number,
): string {
  const shown = displayUnit(unit);
  if (shown === "USD") {
    return maxValue < 1 && maxValue > 0
      ? dollarFine.format(value)
      : dollarCompact.format(value);
  }
  if (shown === "%") return `${compactAxisNum.format(value)}%`;
  if (shown === "s") {
    if (maxValue >= 3600) return `${compactAxisNum.format(value / 3600)} h`;
    if (maxValue >= 120) return `${compactAxisNum.format(value / 60)} min`;
    return `${compactAxisNum.format(value)} s`;
  }
  if (shown === "GB") {
    if (maxValue > 0 && maxValue < 1)
      return `${compactAxisNum.format(value * 1000)} MB`;
    return `${compactAxisNum.format(value)} GB`;
  }
  return compactAxisNum.format(value);
}

function formatLocaleXAxisTick(value: number, spanMs: number): string {
  if (spanMs <= 12 * 3_600_000) return timeOnlyTick.format(value);
  if (spanMs <= 3 * 86_400_000) return dayTimeTick.format(value);
  return dateOnlyTick.format(value);
}

function yAxisEmbeddedUnit(unit: string): boolean {
  const shown = displayUnit(unit);
  return shown === "USD" || shown === "%" || shown === "s" || shown === "GB";
}

export function buildAnalyticsChartOptions({
  data,
  unit,
  stacked,
  overlay,
  palette,
  isNarrow,
  fullRange = false,
  variant = "full",
}: {
  data: AnalyticsResponse;
  unit: string;
  stacked: boolean;
  overlay?: string;
  palette: ChartPalette;
  isNarrow: boolean;
  fullRange?: boolean;
  variant?: AnalyticsChartVariant;
}): Options {
  const isSpark = variant === "spark";
  const textColor = palette.text;
  const shownUnit = displayUnit(unit);
  const clock = data.width < 60_000 ? preciseDate : analyticsDate;
  const hasData = hasMeasurements(data);
  const hasEvents = !isSpark && data.events.length > 0;
  const interactive = !isSpark && (hasData || hasEvents);
  const xRange = computeChartXRange(data, fullRange);
  const spanMs = Math.max(1, xRange.max - xRange.min);

  const groupIndex = new Map<string, number>();
  for (const { id } of [...data.current, ...(data.previous?.series ?? [])]) {
    if (!groupIndex.has(id)) groupIndex.set(id, groupIndex.size);
  }
  const all = [
    { from: data.from, lines: data.current, shift: 0, prior: false },
    ...(data.previous && !isSpark
      ? [
          {
            from: data.previous.from,
            lines: data.previous.series,
            shift: data.from - data.previous.from,
            prior: true,
          },
        ]
      : []),
  ];
  const duplicate = new Map<string, Set<string>>();
  for (const { lines } of all)
    for (const { id, label: seriesLabel } of lines) {
      if (!duplicate.has(seriesLabel)) duplicate.set(seriesLabel, new Set());
      duplicate.get(seriesLabel)!.add(id);
    }

  let maxValue = 0;
  let hasNegative = false;
  for (const { lines } of all) {
    for (const { points } of lines) {
      for (const { value } of points) {
        if (value === null) continue;
        if (value < 0) hasNegative = true;
        if (Math.abs(value) > maxValue) maxValue = Math.abs(value);
      }
    }
  }

  const series: Array<
    BarSeriesOption | LineSeriesOption | ScatterSeriesOption
  > = hasData
    ? all.flatMap(({ from, lines, shift, prior }) =>
        lines.map(({ id, label: seriesLabel, points }) => {
          const name =
            (duplicate.get(seriesLabel)!.size > 1
              ? `${seriesLabel} (${id})`
              : seriesLabel) + (prior ? " (previous period)" : "");
          const samples = points.map(
            ({ at, to, value, sourceFrom, sourceTo }) => {
              const start = Math.max(at, from);
              return [
                start + shift,
                value,
                start,
                to ?? start + data.width,
                sourceFrom ?? null,
                sourceTo ?? null,
              ];
            },
          );
          const nonNullCount = points.filter(
            ({ value }) => value !== null,
          ).length;
          const color =
            palette.series[(groupIndex.get(id) ?? 0) % palette.series.length]!;
          const item = {
            id: JSON.stringify([prior, id]),
            name,
            data: samples,
            encode: { x: 0, y: 1 },
            color,
          };
          if (stacked && id !== overlay && !isSpark) {
            return {
              ...item,
              type: "bar" as const,
              stack: prior ? "prior" : "current",
              ...(prior
                ? {
                    itemStyle: {
                      color: "transparent",
                      borderColor: color,
                      borderWidth: 2,
                    },
                  }
                : {}),
            };
          }
          // Sparklines hide symbols, so isolated samples have no visible line.
          const isolatedSpark =
            isSpark &&
            !points.some(
              ({ value }, index) =>
                value !== null && points[index - 1]?.value != null,
            );
          if ((nonNullCount <= 2 || isolatedSpark) && id !== overlay) {
            return {
              ...item,
              type: "scatter" as const,
              symbol: "circle",
              symbolSize: isSpark ? 5 : 8,
            };
          }
          return {
            ...item,
            type: "line" as const,
            connectNulls: false,
            symbol: "circle",
            symbolSize: isSpark ? 0 : 5,
            showSymbol: !isSpark && (id === overlay || nonNullCount < 40),
            ...(id === overlay
              ? {
                  z: 4,
                  itemStyle: { borderWidth: 1, borderColor: palette.paper },
                }
              : {}),
            lineStyle: {
              type: prior ? ("dashed" as const) : ("solid" as const),
              width: isSpark ? 1.75 : prior ? 1.5 : 2,
            },
            ...(isSpark ? { areaStyle: { opacity: 0.14 } } : {}),
          };
        }),
      )
    : [];

  if (hasEvents)
    series.push({
      id: "events",
      name: "Activity",
      type: "scatter",
      symbol: "triangle",
      symbolSize: 10,
      z: 5,
      tooltip: {
        trigger: "item",
        formatter: (item) => {
          const { event } = item.data as unknown as { event: AnalyticsEvent };
          return `${analyticsDate.format(event.at)} · ${describeEventKind(event.kind)}\n${describeOperationAction(event.action)} · ${event.poolId}`.replace(
            /[{}]/g,
            "",
          );
        },
      },
      data: data.events.map((event) => ({
        event,
        value: [event.at, 0],
        itemStyle: { color: palette.events[event.kind] },
      })),
    });

  // ECharts merges yAxis options on reused instances, so clearing `min: 0` requires
  // an explicit `min: undefined` own-property rather than omitting `min`.
  const autoAxisMin = undefined as unknown as number;

  if (isSpark) {
    return {
      animation: false,
      grid: { left: 4, right: 4, top: 8, bottom: 8 },
      legend: { show: false },
      tooltip: { show: false },
      xAxis: { type: "time", min: xRange.min, max: xRange.max, show: false },
      yAxis: {
        type: "value",
        min: hasNegative ? autoAxisMin : 0,
        show: false,
      },
      dataZoom: [],
      toolbox: { show: false },
      series,
    };
  }

  const showLegend = interactive && series.length > 0;
  const yAxisName = yAxisEmbeddedUnit(unit) ? "" : shownUnit;
  const gridTop = (showLegend ? 38 : 12) + (yAxisName ? 22 : 6);

  return {
    animation: false,
    grid: { left: 66, right: 18, top: gridTop, bottom: 32 },
    legend: {
      show: showLegend,
      type: "scroll",
      top: 4,
      left: 4,
      right: 4,
      itemGap: 14,
      textStyle: { color: textColor, fontSize: 12 },
      pageTextStyle: { color: textColor },
    },
    tooltip: {
      show: interactive,
      trigger: "axis",
      renderMode: "richText",
      confine: true,
      backgroundColor: palette.paper,
      borderColor: palette.fieldBorder,
      textStyle: { color: palette.ink },
      formatter: (input) => {
        const points = (Array.isArray(input) ? input : [input]).filter(
          ({ seriesId, value }) =>
            seriesId !== "events" &&
            Array.isArray(value) &&
            typeof value[1] === "number",
        );
        return points
          .map(({ value, seriesName }) => {
            const [, metric, at, to, sourceFrom, sourceTo] = value as [
              number,
              number,
              number,
              number,
              number | null,
              number | null,
            ];
            const bounds =
              sourceFrom !== null &&
              sourceTo !== null &&
              (sourceFrom !== at || sourceTo !== to)
                ? ` · source ${clock.format(sourceFrom)} to ${clock.format(sourceTo)}`
                : "";
            const formatted = yAxisEmbeddedUnit(unit)
              ? formatAdaptiveYAxisTick(
                  metric,
                  unit,
                  Math.max(maxValue, Math.abs(metric)),
                )
              : `${analyticsNumber.format(metric)} ${shownUnit}`;
            return `${seriesName} · ${clock.format(at)} to ${clock.format(to)} · ${formatted}${bounds}`.replace(
              /[{}]/g,
              "",
            );
          })
          .join("\n");
      },
    },
    xAxis: {
      type: "time",
      min: xRange.min,
      max: xRange.max,
      splitNumber: isNarrow ? 3 : 5,
      axisLabel: {
        color: textColor,
        hideOverlap: true,
        formatter: (value: number) => formatLocaleXAxisTick(value, spanMs),
      },
      axisLine: { lineStyle: { color: palette.border } },
      splitLine: { show: false },
    },
    yAxis: {
      type: "value",
      name: yAxisName,
      nameGap: 10,
      splitNumber: 4,
      min: hasNegative ? autoAxisMin : 0,
      ...(hasData ? {} : { max: 1, interval: 1 }),
      nameTextStyle: { color: textColor, align: "left" },
      axisLabel: {
        color: textColor,
        hideOverlap: true,
        formatter: (value: number) =>
          formatAdaptiveYAxisTick(value, unit, maxValue),
      },
      splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
    },
    dataZoom: interactive
      ? [{ id: "analytics-inside", type: "inside", filterMode: "none" }]
      : [],
    toolbox: {
      show: interactive,
      itemSize: 0,
      feature: {
        dataZoom: {
          yAxisIndex: false,
          filterMode: "none",
          type: [],
          brushStyle: { color: palette.brush },
        },
      },
    },
    series,
  };
}

export function AnalyticsChart({
  data,
  label,
  unit,
  stacked,
  overlay,
  link,
  fullRange = false,
  variant = "full",
}: {
  data: AnalyticsResponse;
  label: string;
  unit: string;
  stacked: boolean;
  overlay?: string;
  link?: string;
  fullRange?: boolean;
  variant?: AnalyticsChartVariant;
}) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType>(null);
  const paletteRef = useRef<ChartPalette | null>(null);
  const [brush, setBrush] = useState(false);
  const [themeRevision, setThemeRevision] = useState(0);
  const [isNarrow, setIsNarrow] = useState(false);
  const isSpark = variant === "spark";
  const empty = !hasMeasurements(data);
  const hasEvents = !isSpark && data.events.length > 0;
  const collapsedEmpty = empty && !hasEvents;
  const interactive = !isSpark && !collapsedEmpty;

  useEffect(() => {
    if (collapsedEmpty) return;
    const host = element.current;
    if (!host) return;
    const instance = init(host, undefined, { renderer: "canvas" });
    chart.current = instance;
    paletteRef.current = resolveChartPalette(host);

    let releaseLink: (() => void) | null = null;
    if (link && !isSpark) {
      instance.group = link;
      releaseLink = retainLinkGroup(link);
    }

    const unsubscribeTheme = subscribeTheme(() => {
      paletteRef.current = resolveChartPalette(host);
      setThemeRevision((n) => n + 1);
    });

    let rafId = 0;
    let lastWidth = -1;
    const size = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? -1;
      if (width >= 0) {
        const narrow = width < 560;
        if (lastWidth < 0 || lastWidth < 560 !== narrow) setIsNarrow(narrow);
        lastWidth = width;
      }
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        instance.resize();
      });
    });
    size.observe(host);

    if (!isSpark) {
      instance.on("click", { seriesId: "events" }, ({ data: pointData }) => {
        const event = (pointData as { event: AnalyticsEvent }).event;
        window.location.hash = analyticsEventHref(event);
      });
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      size.disconnect();
      unsubscribeTheme();
      releaseLink?.();
      instance.dispose();
      chart.current = null;
    };
  }, [link, isSpark, collapsedEmpty]);

  useEffect(() => {
    if (collapsedEmpty) return;
    const instance = chart.current;
    const host = element.current;
    if (!instance || !host) return;
    const palette =
      paletteRef.current ?? (paletteRef.current = resolveChartPalette(host));
    const options = buildAnalyticsChartOptions({
      data,
      unit,
      stacked,
      ...(overlay !== undefined ? { overlay } : {}),
      palette,
      isNarrow,
      fullRange,
      variant,
    });
    instance.setOption(options, { replaceMerge: ["series", "dataZoom"] });
  }, [
    data,
    unit,
    stacked,
    overlay,
    themeRevision,
    isNarrow,
    fullRange,
    variant,
    collapsedEmpty,
  ]);

  useEffect(() => {
    if (!interactive && brush) setBrush(false);
  }, [interactive, brush]);

  if (collapsedEmpty) {
    if (isSpark) {
      return (
        <div
          className="analytics-chart-spark analytics-chart-spark-empty flex h-24 w-full items-center justify-center border-none bg-transparent text-[length:var(--text-xs)]"
          role="img"
          aria-label={`${label}: no data in range`}
        >
          <span className="text-[var(--muted)]">No data in range</span>
        </div>
      );
    }
    return (
      <EmptyState
        layout="compact"
        message={analyticsMetaLabels.noMeasurements}
      />
    );
  }

  if (isSpark) {
    return (
      <div className="analytics-chart-frame analytics-chart-frame-spark relative min-w-0">
        <div
          className="analytics-chart analytics-chart-spark h-24 w-full border-none bg-transparent"
          ref={element}
          role="img"
          aria-label={`${label} trend`}
        />
      </div>
    );
  }

  const applyBrush = (active: boolean) => {
    setBrush(active);
    chart.current?.dispatchAction({
      type: "takeGlobalCursor",
      key: "dataZoomSelect",
      dataZoomSelectActive: active,
    });
  };

  return (
    <div data-slot="analytics-chart-wrap" className="grid min-w-0 gap-2">
      {interactive && (
        <div className="analytics-chart-toolbar inline-flex items-center justify-end gap-1">
          {brush && (
            <span className="analytics-brush-hint text-[length:var(--text-xs)] text-[var(--muted)]">
              Drag across the chart to zoom
            </span>
          )}
          <IconButton
            icon="zoom"
            size="row"
            className="analytics-tool-button"
            pressed={brush}
            label="Brush zoom"
            tooltip="Brush to zoom"
            onClick={() => applyBrush(!brush)}
          />
          <IconButton
            icon="reset"
            size="row"
            className="analytics-tool-button"
            label="Reset chart zoom"
            tooltip="Reset zoom"
            onClick={() => {
              applyBrush(false);
              chart.current?.dispatchAction({ type: "hideTip" });
              chart.current?.dispatchAction({
                type: "dataZoom",
                dataZoomId: "analytics-inside",
                start: 0,
                end: 100,
              });
            }}
          />
        </div>
      )}
      <div className="analytics-chart-frame relative min-w-0">
        <div
          className="history-chart analytics-chart h-[clamp(18.75rem,28vw,24rem)] w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] [&_svg_text]:fill-current"
          ref={element}
          role="img"
          aria-label={`${label} by time`}
        />
      </div>
    </div>
  );
}

export interface TransferDonutSlice {
  zone: string;
  egressGb: number;
  formattedVolume: string;
  shareLabel: string;
  regions: readonly string[];
  seriesIndex: number;
}

export function buildTransferDonutOptions({
  slices,
  palette,
}: {
  slices: readonly TransferDonutSlice[];
  palette: ChartPalette;
}): DonutOptions {
  const gapBorderColor = palette.surface ?? palette.paper;
  return {
    animation: false,
    tooltip: {
      trigger: "item",
      renderMode: "richText",
      confine: true,
      backgroundColor: palette.paper,
      borderColor: palette.fieldBorder,
      textStyle: { color: palette.ink },
      formatter: (input) => {
        const item = Array.isArray(input) ? input[0] : input;
        const slice = (item?.data as { slice?: TransferDonutSlice } | undefined)
          ?.slice;
        if (!slice) return "";
        const codes =
          slice.regions.length > 0 ? ` (${slice.regions.join(", ")})` : "";
        return `${slice.zone}${codes}\n${slice.formattedVolume} · ${slice.shareLabel}`.replace(
          /[{}]/g,
          "",
        );
      },
    },
    series: [
      {
        name: "Data sent out",
        type: "pie",
        radius: ["58%", "86%"],
        center: ["50%", "50%"],
        avoidLabelOverlap: true,
        padAngle: slices.length > 1 ? 2 : 0,
        itemStyle: {
          borderColor: gapBorderColor,
          borderWidth: slices.length > 1 ? 2 : 0,
          borderRadius: 4,
        },
        label: { show: false },
        labelLine: { show: false },
        emphasis: {
          scale: true,
          scaleSize: 4,
        },
        data: slices.map((slice) => ({
          name: slice.zone,
          value: slice.egressGb,
          slice,
          itemStyle: {
            color: palette.series[slice.seriesIndex % palette.series.length]!,
          },
        })),
      },
    ],
  };
}

export function RegionalTransferDonut({
  slices,
  totalLabel,
}: {
  slices: readonly TransferDonutSlice[];
  totalLabel: string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType>(null);
  const paletteRef = useRef<ChartPalette | null>(null);
  const [themeRevision, setThemeRevision] = useState(0);

  useEffect(() => {
    const host = element.current;
    if (!host) return;
    const instance = init(host, undefined, { renderer: "canvas" });
    chart.current = instance;
    paletteRef.current = resolveChartPalette(host);

    const unsubscribeTheme = subscribeTheme(() => {
      paletteRef.current = resolveChartPalette(host);
      setThemeRevision((n) => n + 1);
    });

    let rafId = 0;
    const size = new ResizeObserver(() => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        instance.resize();
      });
    });
    size.observe(host);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      size.disconnect();
      unsubscribeTheme();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = chart.current;
    const host = element.current;
    if (!instance || !host) return;
    const palette =
      paletteRef.current ?? (paletteRef.current = resolveChartPalette(host));
    instance.setOption(buildTransferDonutOptions({ slices, palette }), {
      replaceMerge: ["series"],
    });
  }, [slices, themeRevision]);

  const ariaSummary = slices
    .map(
      (slice) => `${slice.zone} ${slice.formattedVolume} (${slice.shareLabel})`,
    )
    .join(", ");
  return (
    <div className="relative mx-auto w-full max-w-56">
      <div
        className="h-52 w-full text-[var(--muted)]"
        ref={element}
        role="img"
        aria-label={`Data sent out by pricing region: ${totalLabel} total. ${ariaSummary}`}
      />
      <div
        className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-8 text-center text-xs text-[var(--muted)]"
        aria-hidden="true"
      >
        <strong className="text-base text-[var(--ink)] tabular-nums">
          {totalLabel}
        </strong>
        <span>sent out</span>
      </div>
    </div>
  );
}

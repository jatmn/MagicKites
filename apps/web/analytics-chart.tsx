import {
  BarChart, LineChart, PieChart, ScatterChart,
  type BarSeriesOption, type LineSeriesOption, type PieSeriesOption, type ScatterSeriesOption,
} from "echarts/charts";
import {
  DataZoomComponent, GridComponent, LegendComponent, ToolboxComponent, TooltipComponent,
  type DataZoomComponentOption, type GridComponentOption, type LegendComponentOption, type ToolboxComponentOption, type TooltipComponentOption,
} from "echarts/components";
import { connect, disconnect, init, use, type ComposeOption, type EChartsType } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef, useState } from "react";
import type { AnalyticsEvent, AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { analyticsEventHref } from "./dashboard-navigation.ts";
import { analyticsDate, analyticsNumber, hasMeasurements } from "./analytics-model.ts";
import { Button } from "./ui/button.tsx";

export { analyticsDate, analyticsNumber };

use([BarChart, LineChart, PieChart, ScatterChart, DataZoomComponent, GridComponent, LegendComponent, ToolboxComponent, TooltipComponent, CanvasRenderer]);
type Options = ComposeOption<
  BarSeriesOption | LineSeriesOption | ScatterSeriesOption | DataZoomComponentOption | GridComponentOption |
  LegendComponentOption | ToolboxComponentOption | TooltipComponentOption
>;
type DonutOptions = ComposeOption<PieSeriesOption | TooltipComponentOption>;

const preciseDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

const lightSeriesFallback = ["#0a6e4c", "#1d58c4", "#a84c08", "#a32d6b", "#6f5c08", "#5e3ec2", "#0d6b85", "#b8293d"];
const darkSeriesFallback = ["#5ee3b3", "#8cb8ff", "#ffb366", "#ff99cc", "#ebd367", "#c4a6ff", "#6bd1ee", "#ff8f9e"];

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
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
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
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches;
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
    resolveCssColor(style.getPropertyValue(name) || rootStyle.getPropertyValue(name), dark, fallback);
  const fallbackSeries = dark ? darkSeriesFallback : lightSeriesFallback;
  const series = fallbackSeries.map((fallback, index) => readVar(`--analytics-series-${index + 1}`, fallback));
  const muted = readVar("--muted", dark ? "#b4c4dc" : "#43536a");
  return {
    text: resolveCssColor(style.color, dark, muted),
    ink: readVar("--ink", dark ? "#f1f6ff" : "#101b2e"),
    paper: readVar("--paper", dark ? "#151e2c" : "#ffffff"),
    surface: readVar("--surface", dark ? "#223045" : "#e6ecf5"),
    border: readVar("--border", dark ? "#788cac" : "#6a7a91"),
    fieldBorder: readVar("--field-border", dark ? "#92a7c7" : "#52627a"),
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

export function buildAnalyticsChartOptions({ data, unit, stacked, palette, isNarrow }: {
  data: AnalyticsResponse; unit: string; stacked: boolean; palette: ChartPalette; isNarrow: boolean;
}): Options {
  const textColor = palette.text;
  const clock = data.width < 60_000 ? preciseDate : analyticsDate;
  const hasData = hasMeasurements(data);
  const hasEvents = data.events.length > 0;
  const interactive = hasData || hasEvents;
  const groupIndex = new Map<string, number>();
  for (const { id } of [...data.current, ...(data.previous?.series ?? [])]) {
    if (!groupIndex.has(id)) groupIndex.set(id, groupIndex.size);
  }
  const all = [
    { from: data.from, lines: data.current, shift: 0, prior: false },
    ...(data.previous ? [{ from: data.previous.from, lines: data.previous.series, shift: data.from - data.previous.from, prior: true }] : []),
  ];
  const duplicate = new Map<string, Set<string>>();
  for (const { lines } of all) for (const { id, label: seriesLabel } of lines) {
    if (!duplicate.has(seriesLabel)) duplicate.set(seriesLabel, new Set());
    duplicate.get(seriesLabel)!.add(id);
  }
  const series: Options["series"] = hasData ? all.flatMap(({ from, lines, shift, prior }) => lines.map(({ id, label: seriesLabel, points }) => {
    const name = (duplicate.get(seriesLabel)!.size > 1 ? `${seriesLabel} (${id})` : seriesLabel) + (prior ? " · prior" : "");
    const samples = points.map(({ at, to, value, sourceFrom, sourceTo }) => {
      const start = Math.max(at, from);
      return [start + shift, value, start, to ?? start + data.width, sourceFrom ?? null, sourceTo ?? null];
    });
    const color = palette.series[(groupIndex.get(id) ?? 0) % palette.series.length]!;
    const item = { id: JSON.stringify([prior, id]), name, data: samples, encode: { x: 0, y: 1 }, color };
    return stacked ? {
      ...item, type: "bar" as const, stack: prior ? "prior" : "current",
      itemStyle: prior ? { color: "transparent", borderColor: color, borderWidth: 2 } : undefined,
    } : {
      ...item, type: "line" as const, connectNulls: false, symbolSize: 5, showSymbol: points.filter(({ value }) => value !== null).length < 40,
      lineStyle: { type: prior ? "dashed" as const : "solid" as const, width: prior ? 1.5 : 2 },
    };
  })) : [];
  if (hasEvents) series.push({
    id: "events", name: "Activity", type: "scatter", symbol: "triangle", symbolSize: 10, z: 5,
    tooltip: {
      trigger: "item",
      formatter: (item) => {
        const { event } = item.data as unknown as { event: AnalyticsEvent };
        return `${analyticsDate.format(event.at)} · ${event.kind}\n${event.action} · ${event.poolId}`.replace(/[{}]/g, "");
      },
    },
    data: data.events.map((event) => ({ event, value: [event.at, 0], itemStyle: { color: palette.events[event.kind] } })),
  });
  const hasNegative = [...data.current, ...(data.previous?.series ?? [])]
    .some(({ points }) => points.some(({ value }) => value !== null && value < 0));
  return {
    animation: false,
    grid: { left: 62, right: 20, top: hasData ? 44 : 36, bottom: interactive ? 58 : 34 },
    legend: {
      show: interactive,
      type: "scroll", top: 6, right: 22, textStyle: { color: textColor }, pageTextStyle: { color: textColor },
    },
    tooltip: {
      show: interactive,
      trigger: "axis", renderMode: "richText", confine: true,
      backgroundColor: palette.paper, borderColor: palette.fieldBorder,
      textStyle: { color: palette.ink },
      formatter: (input) => {
        const points = (Array.isArray(input) ? input : [input]).filter(({ seriesId, value }) => seriesId !== "events" && Array.isArray(value) && typeof value[1] === "number");
        return points.map(({ value, seriesName }) => {
          const [, metric, at, to, sourceFrom, sourceTo] = value as [number, number, number, number, number | null, number | null];
          const bounds = sourceFrom !== null && sourceTo !== null && (sourceFrom !== at || sourceTo !== to)
            ? ` · source ${clock.format(sourceFrom)} to ${clock.format(sourceTo)}` : "";
          return `${seriesName} · ${clock.format(at)} to ${clock.format(to)} · ${analyticsNumber.format(metric)} ${unit}${bounds}`.replace(/[{}]/g, "");
        }).join("\n");
      },
    },
    xAxis: {
      type: "time", min: data.from, max: data.to, splitNumber: isNarrow ? 3 : 6,
      axisLabel: { color: textColor, hideOverlap: true },
      axisLine: { lineStyle: { color: palette.border } },
      splitLine: { show: false },
    },
    yAxis: {
      type: "value", name: unit, min: hasNegative ? undefined : 0,
      ...(hasData ? {} : { max: 1, interval: 1 }),
      nameTextStyle: { color: textColor },
      axisLabel: { color: textColor, hideOverlap: true },
      splitLine: { lineStyle: { color: palette.border, type: "dashed" } },
    },
    dataZoom: interactive ? [
      { type: "inside", filterMode: "none" },
      { id: "analytics-slider", type: "slider", filterMode: "none", textStyle: { color: textColor }, borderColor: palette.border },
    ] : [],
    toolbox: {
      show: interactive,
      feature: { dataZoom: { yAxisIndex: false, filterMode: "none", type: [], brushStyle: { color: palette.brush } } },
    },
    series,
  };
}

export function AnalyticsChart({ data, label, unit, stacked, link }: {
  data: AnalyticsResponse; label: string; unit: string; stacked: boolean; link?: string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType>(null);
  const paletteRef = useRef<ChartPalette | null>(null);
  const [brush, setBrush] = useState(false);
  const [themeRevision, setThemeRevision] = useState(0);
  const [isNarrow, setIsNarrow] = useState(false);
  const empty = !hasMeasurements(data);
  const interactive = !empty || data.events.length > 0;

  useEffect(() => {
    const host = element.current!;
    const instance = init(host, undefined, { renderer: "canvas" });
    chart.current = instance;
    paletteRef.current = resolveChartPalette(host);

    let releaseLink: (() => void) | null = null;
    if (link) {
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
        if (lastWidth < 0 || (lastWidth < 560) !== narrow) setIsNarrow(narrow);
        lastWidth = width;
      }
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        instance.resize();
      });
    });
    size.observe(host);

    instance.on("click", { seriesId: "events" }, ({ data: pointData }) => {
      const event = (pointData as { event: AnalyticsEvent }).event;
      window.location.hash = analyticsEventHref(event);
    });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      size.disconnect();
      unsubscribeTheme();
      releaseLink?.();
      instance.dispose();
      chart.current = null;
    };
  }, [link]);

  useEffect(() => {
    const instance = chart.current;
    const host = element.current;
    if (!instance || !host) return;
    const palette = paletteRef.current ?? (paletteRef.current = resolveChartPalette(host));
    const options = buildAnalyticsChartOptions({ data, unit, stacked, palette, isNarrow });
    instance.setOption(options, { replaceMerge: ["series", "dataZoom"] });
  }, [data, unit, stacked, themeRevision, isNarrow]);

  useEffect(() => {
    if (!interactive && brush) setBrush(false);
  }, [interactive, brush]);

  const applyBrush = (active: boolean) => {
    setBrush(active);
    chart.current?.dispatchAction({ type: "takeGlobalCursor", key: "dataZoomSelect", dataZoomSelectActive: active });
  };
  return <>
    {interactive && <div className="analytics-actions">
      <Button aria-pressed={brush} onClick={() => applyBrush(!brush)}>Brush range</Button>
      <Button onClick={() => {
        applyBrush(false);
        chart.current?.dispatchAction({ type: "hideTip" });
        chart.current?.dispatchAction({ type: "dataZoom", dataZoomId: "analytics-slider", start: 0, end: 100 });
      }}>Reset zoom</Button>
      {brush && <span className="muted">Drag across the chart to zoom to a time range.</span>}
    </div>}
    <div className="analytics-chart-frame" data-empty={empty ? "true" : undefined}>
      <div className="history-chart analytics-chart" ref={element} role="img"
        aria-label={empty ? `${label} by time: no measurements for this range` : `${label} by time`} />
      {empty && <p className="analytics-chart-empty">No measurements for this range</p>}
    </div>
  </>;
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
        const slice = (item?.data as { slice?: TransferDonutSlice } | undefined)?.slice;
        if (!slice) return "";
        const codes = slice.regions.length > 0 ? ` (${slice.regions.join(", ")})` : "";
        return `${slice.zone}${codes}\n${slice.formattedVolume} · ${slice.shareLabel}`.replace(/[{}]/g, "");
      },
    },
    series: [{
      name: "Outbound transfer",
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
    }],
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
    const palette = paletteRef.current ?? (paletteRef.current = resolveChartPalette(host));
    instance.setOption(buildTransferDonutOptions({ slices, palette }), { replaceMerge: ["series"] });
  }, [slices, themeRevision]);

  const ariaSummary = slices.map((slice) => `${slice.zone} ${slice.formattedVolume} (${slice.shareLabel})`).join(", ");
  return <div className="transfer-donut-frame">
    <div
      className="transfer-donut-chart"
      ref={element}
      role="img"
      aria-label={`Outbound transfer by pricing region: ${totalLabel} total. ${ariaSummary}`}
    />
    <div className="transfer-donut-center" aria-hidden="true">
      <strong>{totalLabel}</strong>
      <span>outbound</span>
    </div>
  </div>;
}

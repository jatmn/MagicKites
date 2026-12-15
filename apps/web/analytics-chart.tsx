import { BarChart, LineChart, ScatterChart, type BarSeriesOption, type LineSeriesOption, type ScatterSeriesOption } from "echarts/charts";
import {
  DataZoomComponent, GridComponent, LegendComponent, ToolboxComponent, TooltipComponent,
  type DataZoomComponentOption, type GridComponentOption, type LegendComponentOption, type ToolboxComponentOption, type TooltipComponentOption,
} from "echarts/components";
import { connect, init, use, type ComposeOption, type EChartsType } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef, useState } from "react";
import type { AnalyticsEvent, AnalyticsResponse } from "../../packages/metrics/analytics.ts";
import { analyticsEventHref } from "./dashboard-navigation.ts";
import { analyticsDate, analyticsNumber } from "./analytics-model.ts";
import { Button } from "./ui/button.tsx";

export { analyticsDate, analyticsNumber };

use([BarChart, LineChart, ScatterChart, DataZoomComponent, GridComponent, LegendComponent, ToolboxComponent, TooltipComponent, SVGRenderer]);
type Options = ComposeOption<
  BarSeriesOption | LineSeriesOption | ScatterSeriesOption | DataZoomComponentOption | GridComponentOption |
  LegendComponentOption | ToolboxComponentOption | TooltipComponentOption
>;

const preciseDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const colors = Array.from({ length: 8 }, (_, index) => `var(--analytics-series-${index + 1})`);
const eventColors = {
  scale: "var(--analytics-series-7)", upgrade: "var(--analytics-series-6)", pause: "var(--analytics-series-3)",
  drain: "var(--muted)", error: "var(--analytics-series-8)",
};

export function AnalyticsChart({ data, label, unit, stacked, link }: {
  data: AnalyticsResponse; label: string; unit: string; stacked: boolean; link?: string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType>(null);
  const [brush, setBrush] = useState(false);
  const [themeRevision, setThemeRevision] = useState(0);
  useEffect(() => {
    const host = element.current!;
    const instance = init(host, undefined, { renderer: "svg" });
    chart.current = instance;
    if (link) {
      instance.group = link;
      connect(link);
    }
    const updateColor = () => setThemeRevision((n) => n + 1);
    const theme = new MutationObserver(updateColor);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", updateColor);
    let rafId = 0;
    const size = new ResizeObserver(() => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        instance.resize();
      });
    });
    size.observe(host);
    instance.on("click", { seriesId: "events" }, ({ data }) => {
      const event = (data as { event: AnalyticsEvent }).event;
      window.location.hash = analyticsEventHref(event);
    });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      size.disconnect();
      theme.disconnect();
      scheme.removeEventListener("change", updateColor);
      instance.dispose();
      chart.current = null;
    };
  }, [link]);
  useEffect(() => {
    const host = element.current!;
    const textColor = getComputedStyle(host).color;
    const clock = data.width < 60_000 ? preciseDate : analyticsDate;
    const groupIndex = new Map<string, number>();
    for (const { id } of [...data.current, ...(data.previous?.series ?? [])]) {
      if (!groupIndex.has(id)) groupIndex.set(id, groupIndex.size);
    }
    const all = [
      { from: data.from, lines: data.current, shift: 0, prior: false },
      ...(data.previous ? [{ from: data.previous.from, lines: data.previous.series, shift: data.from - data.previous.from, prior: true }] : []),
    ];
    const duplicate = new Map<string, Set<string>>();
    for (const { lines } of all) for (const { id, label } of lines) {
      if (!duplicate.has(label)) duplicate.set(label, new Set());
      duplicate.get(label)!.add(id);
    }
    const series: Options["series"] = all.flatMap(({ from, lines, shift, prior }) => lines.map(({ id, label, points }) => {
      const name = (duplicate.get(label)!.size > 1 ? `${label} (${id})` : label) + (prior ? " · prior" : "");
      const samples = points.map(({ at, to, value, sourceFrom, sourceTo }) => {
        const start = Math.max(at, from);
        return [start + shift, value, start, to ?? start + data.width, sourceFrom ?? null, sourceTo ?? null];
      });
      const color = colors[(groupIndex.get(id) ?? 0) % colors.length];
      const item = { id: JSON.stringify([prior, id]), name, data: samples, encode: { x: 0, y: 1 }, color };
      return stacked ? {
        ...item, type: "bar" as const, stack: prior ? "prior" : "current",
        itemStyle: prior ? { color: "transparent", borderColor: color, borderWidth: 2 } : undefined,
      } : {
        ...item, type: "line" as const, connectNulls: false, symbolSize: 5, showSymbol: points.filter(({ value }) => value !== null).length < 40,
        lineStyle: { type: prior ? "dashed" as const : "solid" as const },
      };
    }));
    if (data.events.length) series.push({
      id: "events", name: "Activity", type: "scatter", symbol: "triangle", symbolSize: 10, z: 5,
      tooltip: { trigger: "item", formatter: (item) => {
        const { event } = item.data as unknown as { event: AnalyticsEvent };
        return `${analyticsDate.format(event.at)} · ${event.kind}\n${event.action} · ${event.poolId}`.replace(/[{}]/g, "");
      } },
      data: data.events.map((event) => ({ event, value: [event.at, 0], itemStyle: { color: eventColors[event.kind] } })),
    });
    const isNarrow = element.current!.clientWidth < 560;
    const options: Options = {
      animation: false,
      grid: { left: 62, right: 20, top: 44, bottom: 58 },
      legend: { type: "scroll", top: 6, right: 22, textStyle: { color: textColor } },
      tooltip: {
        trigger: "axis", renderMode: "richText", confine: true,
        backgroundColor: "var(--paper)", borderColor: "var(--field-border)",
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
      xAxis: { type: "time", min: data.from, max: data.to, splitNumber: isNarrow ? 3 : 6, axisLabel: { color: textColor, hideOverlap: true } },
      yAxis: { type: "value", name: unit, min: 0, nameTextStyle: { color: textColor }, axisLabel: { color: textColor, hideOverlap: true } },
      dataZoom: [{ type: "inside", filterMode: "none" }, { id: "analytics-slider", type: "slider", filterMode: "none", textStyle: { color: textColor } }],
      toolbox: {
        feature: { dataZoom: { yAxisIndex: false, filterMode: "none", type: [], brushStyle: { color: "#4c76d944" } } },
      },
      series,
    };
    chart.current?.setOption(options, { replaceMerge: ["series"] });
  }, [data, unit, stacked, themeRevision]);
  const applyBrush = (active: boolean) => {
    setBrush(active);
    chart.current?.dispatchAction({ type: "takeGlobalCursor", key: "dataZoomSelect", dataZoomSelectActive: active });
  };
  return <>
    <div className="analytics-actions">
      <Button aria-pressed={brush} onClick={() => applyBrush(!brush)}>Brush range</Button>
      <Button onClick={() => {
        applyBrush(false);
        chart.current?.dispatchAction({ type: "hideTip" });
        chart.current?.dispatchAction({ type: "dataZoom", dataZoomId: "analytics-slider", start: 0, end: 100 });
      }}>Reset zoom</Button>
      {brush && <span className="muted">Drag across the chart to zoom to a time range.</span>}
    </div>
    <div className="history-chart analytics-chart" ref={element} role="img" aria-label={`${label} by time`} />
  </>;
}

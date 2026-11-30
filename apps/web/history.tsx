import { useQuery } from "@tanstack/react-query";
import { LineChart, type LineSeriesOption } from "echarts/charts";
import {
  DataZoomComponent, GridComponent, LegendComponent, TooltipComponent,
  type DataZoomComponentOption, type GridComponentOption, type LegendComponentOption, type TooltipComponentOption,
} from "echarts/components";
import { init, use, type ComposeOption, type EChartsType } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { formatBucket, historyLines, type MetricsResponse } from "./history-model.ts";
import { fetchJson, queries } from "./queries.ts";
import { CardTitle } from "./ui/card.tsx";

use([LineChart, DataZoomComponent, GridComponent, LegendComponent, TooltipComponent, SVGRenderer]);
type Options = ComposeOption<LineSeriesOption | DataZoomComponentOption | GridComponentOption | LegendComponentOption | TooltipComponentOption>;
type PoolChoice = { id: string; name: string };

const metrics = {
  cpuCores: "CPU cores", ramBytes: "RAM", ephemeralStorageBytes: "Ephemeral storage", outboundBytes: "Outbound traffic",
};
const ranges = ["1h", "5h", "12h", "24h", "3d", "7d", "30d", "90d", "1y"];

function HistoryChart({ data, label, lines }: {
  data: MetricsResponse; label: string; lines: ReturnType<typeof historyLines>;
}) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType>(null);
  useEffect(() => {
    const host = element.current!;
    const instance = init(host, undefined, { renderer: "svg" });
    chart.current = instance;
    const size = new ResizeObserver(() => instance.resize());
    size.observe(host);
    return () => {
      size.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);
  useEffect(() => {
    const options: Options = {
      animation: false,
      grid: { left: 60, right: 22, top: 42, bottom: 60 },
      legend: { top: 4 },
      tooltip: { trigger: "axis", renderMode: "richText", backgroundColor: "var(--paper)", borderColor: "var(--field-border)" },
      xAxis: { type: "time", min: data.from, max: data.to },
      yAxis: { type: "value", name: data.unit, min: 0 },
      dataZoom: [{ type: "inside", filterMode: "none" }, { type: "slider", filterMode: "none" }],
      series: [
        {
          name: "Average", type: "line", data: lines.average, connectNulls: false,
          symbolSize: 4, color: "var(--history-average)",
        },
        {
          name: "Highest 1-minute average", type: "line", data: lines.peak, connectNulls: false,
          symbolSize: 4, color: "var(--history-peak)", lineStyle: { type: "dashed" },
        },
      ],
    };
    chart.current?.setOption(options);
  }, [data, lines]);
  return <div className="history-chart" ref={element} role="img"
    aria-label={`${label}, average and highest 1-minute average`} />;
}

function History({ pools }: { pools: readonly PoolChoice[] }) {
  const [selectedPool, setPool] = useState("");
  const [metric, setMetric] = useState<keyof typeof metrics>("cpuCores");
  const [range, setRange] = useState(ranges[0]!);
  const pool = pools.some(({ id }) => id === selectedPool) ? selectedPool : "";
  useEffect(() => {
    if (pool !== selectedPool) setPool(pool);
  }, [pool, selectedPool]);
  const params = new URLSearchParams({ metric, preset: range, scope: pool ? "pool" : "fleet" });
  if (pool) params.set("id", pool);
  const path = `/v1/metrics?${params}`;
  const { data, isError, isPending } = useQuery({
    queryKey: ["manager-history", path],
    queryFn: ({ signal }) => fetchJson<MetricsResponse>(path, signal),
    refetchInterval: 60_000,
  }, queries);
  const lines = useMemo(() => data && historyLines(data.points), [data]);
  const status = isError ? "History is unavailable right now." : isPending ? "Loading…" :
    data && lines?.measured
      ? `Average and highest 1-minute average per ${formatBucket(data.bucketMilliseconds)} · gaps are missing data`
      : "No history for this range yet.";
  return <>
    <CardTitle>History</CardTitle>
    <div className="filters">
      <label>Scope <select value={pool} onChange={(event) => setPool(event.target.value)}>
        <option value="">Fleet</option>
        {pools.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Metric <select value={metric} onChange={(event) => setMetric(event.target.value as keyof typeof metrics)}>
        {Object.entries(metrics).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>Range <select value={range} onChange={(event) => setRange(event.target.value)}>
        {ranges.map((range) => <option key={range}>{range}</option>)}
      </select></label>
    </div>
    {data && lines?.measured ? <HistoryChart key={path} data={data} label={metrics[metric]} lines={lines} /> : null}
    <p className="muted" role="status">{status}</p>
  </>;
}

export function createHistory(container: HTMLElement) {
  const root = createRoot(container);
  let generation = 0;
  return {
    setPools(pools: readonly PoolChoice[]) {
      container.hidden = false;
      root.render(<History key={generation} pools={pools} />);
    },
    hide() {
      generation++;
      container.hidden = true;
      root.render(null);
      queries.removeQueries({ queryKey: ["manager-history"] });
    },
  };
}

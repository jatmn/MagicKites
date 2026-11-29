import { formatBucket, seriesPaths, type ChartPoint } from "./charts.ts";

const svgNamespace = "http://www.w3.org/2000/svg";
const metrics: Array<[string, string]> = [
  ["cpuCores", "CPU cores"], ["ramBytes", "RAM"], ["ephemeralStorageBytes", "Ephemeral storage"], ["outboundBytes", "Outbound traffic"],
];
const ranges = ["1h", "5h", "12h", "24h", "3d", "7d", "30d", "90d", "1y"];

function option(value: string, label: string): HTMLOptionElement {
  const element = document.createElement("option");
  element.value = value;
  element.textContent = label;
  return element;
}

function label(text: string, control: HTMLElement): HTMLLabelElement {
  const element = document.createElement("label");
  element.textContent = text;
  element.append(control);
  return element;
}

/** The history panel: one metric at fleet or pool scope over a preset range. */
export function createHistory(container: HTMLElement) {
  const scope = document.createElement("select");
  const metric = document.createElement("select");
  const range = document.createElement("select");
  for (const [value, text] of metrics) metric.append(option(value, text));
  for (const value of ranges) range.append(option(value, value));
  const status = document.createElement("p");
  status.className = "muted";
  status.setAttribute("role", "status");
  const chart = document.createElementNS(svgNamespace, "svg");
  chart.setAttribute("viewBox", "0 0 600 160");
  chart.setAttribute("class", "history-chart");
  chart.setAttribute("role", "img");
  const heading = document.createElement("h2");
  heading.textContent = "History";
  const controls = document.createElement("div");
  controls.className = "filters";
  controls.append(label("Scope", scope), label("Metric", metric), label("Range", range));
  container.replaceChildren(heading, controls, chart, status);
  let request = 0;
  let refresh: ReturnType<typeof setInterval> | undefined;

  async function load() {
    const current = ++request;
    const params = new URLSearchParams({ metric: metric.value, preset: range.value });
    if (scope.value) params.set("scope", "pool"), params.set("id", scope.value);
    else params.set("scope", "fleet");
    status.textContent = "Loading…";
    try {
      const response = await fetch(`/v1/metrics?${params}`, {
        credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(9_000),
      });
      if (current !== request) return;
      if (!response.ok) throw new Error("metrics-unavailable");
      const data = await response.json() as {
        unit: string; from: number; to: number; bucketMilliseconds: number; points: ChartPoint[];
      };
      const drawn = seriesPaths(data.points, { from: data.from, to: data.to }, { width: 600, height: 160 });
      const peak = document.createElementNS(svgNamespace, "path");
      peak.setAttribute("d", drawn.peak);
      peak.setAttribute("class", "history-peak");
      const average = document.createElementNS(svgNamespace, "path");
      average.setAttribute("d", drawn.average);
      average.setAttribute("class", "history-average");
      chart.replaceChildren(peak, average);
      chart.setAttribute("aria-label", `${metric.selectedOptions[0]?.textContent ?? ""}, average and highest 1-minute average`);
      const measured = data.points.filter(({ average: value }) => value !== null).length;
      status.textContent = measured
        ? `Average and highest 1-minute average per ${formatBucket(data.bucketMilliseconds)} · top of chart ${drawn.maximum.toPrecision(3)} ${data.unit} · gaps are missing data`
        : "No history for this range yet.";
    } catch {
      if (current === request) status.textContent = "History is unavailable right now.";
    }
  }

  for (const control of [scope, metric, range]) control.addEventListener("change", () => void load());
  return {
    /** Offer the fleet and the pools the session can see, keeping the current choice when it is still there. */
    setPools(pools: ReadonlyArray<{ id: string; name: string }>) {
      const selected = scope.value;
      scope.replaceChildren(option("", "Fleet"), ...pools.map(({ id, name }) => option(id, name)));
      if ([...scope.options].some(({ value }) => value === selected)) scope.value = selected;
      container.hidden = false;
      void load();
      // Keep the newest buckets coming in while the page is open and visible.
      clearInterval(refresh);
      refresh = setInterval(() => { if (!document.hidden) void load(); }, 60_000);
    },
    hide() {
      clearInterval(refresh);
      request++;
      container.hidden = true;
      chart.replaceChildren();
      status.textContent = "";
    },
  };
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge, formatUsage, JobLink, LifecycleBadge, LimitAttentionBadge, LocalTime, MetricTrack, runnerResourceReadings, Stat } from "./fleet-view.tsx";
import {
  bytes, cores, count, displayAgent, downloadTextFile, formatDuration, resolveRowLifecycle,
  runnerLimitEnforcement, type ContainerRow,
} from "./fleet-model.ts";
import { fetchJson } from "./queries.ts";
import type { RunningJobView } from "./jobs-model.ts";
import { Button } from "./ui/button.tsx";

const logWindows = [
  { id: "15m", label: "Last 15m", ms: 15 * 60_000 },
  { id: "1h", label: "Last 1h", ms: 60 * 60_000 },
  { id: "6h", label: "Last 6h", ms: 6 * 60 * 60_000 },
  { id: "24h", label: "Last 24h", ms: 24 * 60 * 60_000 },
] as const;
type LogWindowId = typeof logWindows[number]["id"];
const logLimits = ["200", "500", "1000"] as const;
type LogLimit = typeof logLimits[number];

interface AppliedLogQuery {
  search: string;
  windowId: LogWindowId;
  limit: LogLimit;
}

interface LogItem {
  timestamp: string;
  pod: string | null;
  container: string | null;
  message: string;
}

interface LogsResponse {
  items: LogItem[];
  nextOffset: number | null;
}

function formatLogLines(items: readonly LogItem[]): string {
  return items.map(({ timestamp, pod, container, message }) => `${timestamp} ${pod ?? ""} ${container ?? ""} ${message}`).join("\n");
}

function section(title: string, entries: Array<[string, ReactNode]>) {
  return <section key={title} className="dialog-section">
    <h3>{title}</h3>
    <dl className="dialog-data">{entries.map(([label, value]) => <Stat key={label} label={label}>{value}</Stat>)}</dl>
  </section>;
}

/** Logs are scoped to a runner's container, read on demand, and dropped on close. */
function RunnerLogs({ runnerId, pod, container }: { runnerId: string; pod: string; container: string }) {
  const [message, setMessage] = useState("");
  const [logs, setLogs] = useState<string | null>(null);
  const [hasLines, setHasLines] = useState(false);
  const [search, setSearch] = useState("");
  const [windowId, setWindowId] = useState<LogWindowId>("15m");
  const [limit, setLimit] = useState<LogLimit>("200");
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [autoTail, setAutoTail] = useState(false);
  const [loading, setLoading] = useState(false);
  const appliedQueryRef = useRef<AppliedLogQuery>({ search: "", windowId: "15m", limit: "200" });
  const hasStartedLoadRef = useRef(false);
  const hasLinesRef = useRef(false);
  const nextOffsetRef = useRef<number | null>(null);
  const anchorRef = useRef<{ from: number; to: number } | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const tailTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  useEffect(() => () => {
    inFlight.current?.abort();
    inFlight.current = null;
    clearInterval(tailTimer.current);
  }, []);

  const readLogs = useCallback(async (mode: "fresh" | "older" | "tail" = "fresh", queryOverride?: AppliedLogQuery) => {
    if (mode === "tail" && document.hidden) return;
    if (mode === "fresh") hasStartedLoadRef.current = true;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const query = queryOverride ?? appliedQueryRef.current;
    if (queryOverride) appliedQueryRef.current = queryOverride;
    const selectedWindow = logWindows.find((entry) => entry.id === query.windowId) ?? logWindows[0];
    let from: number;
    let to: number;
    let offset = 0;
    if (mode === "older" && nextOffsetRef.current !== null && anchorRef.current) {
      ({ from, to } = anchorRef.current);
      offset = nextOffsetRef.current;
    } else {
      to = Date.now();
      from = to - selectedWindow.ms;
      anchorRef.current = { from, to };
    }
    setLoading(true);
    if (mode === "fresh") {
      setLogs(null);
      hasLinesRef.current = false;
      setHasLines(false);
      nextOffsetRef.current = null;
      setNextOffset(null);
      setMessage("Loading logs…");
    } else if (mode === "older") {
      setMessage("Loading older logs…");
    }
    try {
      const params = new URLSearchParams({
        from: String(from),
        to: String(to),
        limit: query.limit,
        offset: String(offset),
        pod,
        container,
      });
      const trimmedSearch = query.search.trim();
      if (trimmedSearch) params.set("search", trimmedSearch.slice(0, 256));
      const { items, nextOffset: next } = await fetchJson<LogsResponse>(
        `/v1/runners/${encodeURIComponent(runnerId)}/logs?${params}`,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      nextOffsetRef.current = next;
      setNextOffset(next);
      if (mode === "older") {
        if (items.length) {
          const olderText = formatLogLines(items);
          const alreadyHasLines = hasLinesRef.current;
          setLogs((current) => current && alreadyHasLines ? `${current}\n${olderText}` : olderText);
          hasLinesRef.current = true;
          setHasLines(true);
          setMessage(`Loaded ${items.length} older ${items.length === 1 ? "line" : "lines"}.`);
        } else {
          setMessage("No older log lines in this window.");
        }
      } else {
        setMessage(mode === "tail" ? `Auto-tailing every 5s · updated ${new Date().toLocaleTimeString()}` : "");
        if (items.length) {
          setLogs(formatLogLines(items));
          hasLinesRef.current = true;
          setHasLines(true);
        } else {
          setLogs(`No log lines in ${selectedWindow.label.toLowerCase()}${trimmedSearch ? ` matching "${trimmedSearch}"` : ""}.`);
          hasLinesRef.current = false;
          setHasLines(false);
        }
      }
    } catch {
      if (!controller.signal.aborted) setMessage("Logs are unavailable right now.");
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setLoading(false);
      }
    }
  }, [container, pod, runnerId]);

  useEffect(() => {
    clearInterval(tailTimer.current);
    if (!autoTail || !hasStartedLoadRef.current) return;
    const tick = () => {
      if (!document.hidden) void readLogs("tail");
    };
    if (!inFlight.current) tick();
    tailTimer.current = setInterval(tick, 5_000);
    const onVisibility = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(tailTimer.current);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [autoTail, readLogs]);

  return <section className="dialog-section">
    <h3>Logs</h3>
    <form className="log-controls" onSubmit={(event) => {
      event.preventDefault();
      void readLogs("fresh", { search: search.trim(), windowId, limit });
    }}>
      <label className="log-search">Search
        <input type="search" value={search} maxLength={256} placeholder="Filter log lines…"
          onChange={(event) => setSearch(event.target.value)} />
      </label>
      <label>Window
        <select value={windowId} onChange={(event) => setWindowId(event.target.value as LogWindowId)}>
          {logWindows.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      <label>Lines
        <select value={limit} onChange={(event) => setLimit(event.target.value as LogLimit)}>
          {logLimits.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <label className="field-check log-tail-toggle">
        <input type="checkbox" checked={autoTail} onChange={(event) => {
          const enabled = event.target.checked;
          if (enabled && !hasStartedLoadRef.current) {
            void readLogs("fresh", { search: search.trim(), windowId, limit });
          }
          setAutoTail(enabled);
        }} />
        Auto-tail (5s)
      </label>
      <div className="dashboard-page-actions log-actions">
        <Button type="submit" disabled={loading}>{logs === null ? "Show recent logs" : "Refresh logs"}</Button>
        {nextOffset !== null && <Button type="button" disabled={loading} onClick={() => {
          setAutoTail(false);
          void readLogs("older");
        }}>Load older</Button>}
        {hasLines && logs && <>
          <Button type="button" onClick={() => void navigator.clipboard?.writeText(logs).then(() => setMessage("Copied logs.")).catch(() => {})}>Copy logs</Button>
          <Button type="button" onClick={() => {
            downloadTextFile(`${runnerId}-${container}.log`, logs, "text/plain;charset=utf-8");
            setMessage("Downloaded log file.");
          }}>Download .log</Button>
        </>}
      </div>
    </form>
    {message && <p className="muted" role="status">{message}</p>}
    {logs !== null && <pre className="logs">{logs}</pre>}
  </section>;
}

function formatLimitEnforcement(mode: "cgroup-v2" | "supervisor" | "none"): string {
  switch (mode) {
    case "cgroup-v2": return "Enforced (cgroup v2)";
    case "supervisor": return "Enforced (in-container supervisor)";
    case "none": return "Not enforced (pod maximum applies)";
  }
}

export function RunnerDetail({ row, viewLogs, liveJob }: { row: ContainerRow; viewLogs: boolean; liveJob?: RunningJobView }) {
  const { pool, runner, pod, container } = row;
  const lifecycle = resolveRowLifecycle(row);
  const agent = displayAgent(row);
  const currentJob = liveJob
    ? { id: liveJob.id, label: liveJob.label, startedAt: liveJob.startedAt, webUrl: liveJob.webUrl }
    : agent?.job ?? null;
  const { cpu, ram } = runnerResourceReadings(row);
  const enforcement = runnerLimitEnforcement(row);

  const currentJobBanner = <section className="runner-current-job" aria-label="Current job">
    <div className="runner-current-job-head">
      <span className="pool-current-job-label">Current job</span>
      {currentJob
        ? <Badge label="Running job" tone="active" />
        : <Badge label="Idle" tone="good" />}
    </div>
    {currentJob ? <div className="runner-current-job-body">
      <strong><JobLink job={currentJob} /></strong>
      {liveJob && <span className="muted"> · {liveJob.pipelineName}{liveJob.buildNumber ? ` #${liveJob.buildNumber}` : ""}{liveJob.repository ? ` (${liveJob.repository})` : ""}</span>}
      {currentJob.startedAt !== null && <span className="muted"> · Started <LocalTime value={currentJob.startedAt} /> ({formatDuration(Math.max(0, Date.now() - currentJob.startedAt))})</span>}
    </div> : <p className="muted runner-current-job-idle">Idle — waiting for the next Buildkite job.</p>}
  </section>;

  const sections = [
    section("Lifecycle & Buildkite agent", [
      ["Status", <LifecycleBadge lifecycle={lifecycle} />],
      ...(lifecycle.detail ? [["Status detail", lifecycle.detail] as [string, ReactNode]] : []),
      ...(lifecycle.stale && lifecycle.lastSeenAt !== null
        ? [["Last observed state", <LocalTime value={lifecycle.lastSeenAt} />] as [string, ReactNode]] : []),
      ["Manager state", runner.state],
      ["Activity", agent?.activity === "busy" ? "Running job" : agent?.activity === "idle" ? "Idle" : lifecycle.state === "Unknown" ? "Unknown" : "Not active"],
      ["Current job", currentJob ? <JobLink job={currentJob} /> : agent?.activity === "busy" ? "Job details unavailable" : lifecycle.state === "Unknown" ? "Unknown" : "Idle"],
      ["Job started", currentJob?.startedAt ? <><LocalTime value={currentJob.startedAt} /> ({formatDuration(Date.now() - currentJob.startedAt)})</> : <LocalTime value={null} />],
      ["Paused", agent?.paused == null ? "Unknown" : agent.paused ? "Yes" : "No"],
      ["Agent ID", agent?.id ?? "Not registered"],
    ]),
    section("Pod resources", [
      ["CPU used / Configured limit", cpu.limit !== null
        ? <div className="runner-metric">
          <span className="runner-metric-value">
            {formatUsage(cpu.used, cpu.limit, cores)}
            <LimitAttentionBadge ratio={cpu.ratio} metric="cpu" />
          </span>
          <MetricTrack metric="cpu" label="Runner CPU utilization against configured limit" value={cpu.used} limit={cpu.limit} format={cores} />
        </div>
        : <>{cpu.used === null ? "—" : cores(cpu.used)} <small className="muted">No limit set</small></>],
      ["Configured CPU", cpu.limit !== null ? cpu.configured : "No limit set"],
      ["Memory used / Configured limit", ram.limit !== null
        ? <div className="runner-metric">
          <span className="runner-metric-value">
            {formatUsage(ram.used, ram.limit, bytes)}
            <LimitAttentionBadge ratio={ram.ratio} metric="ram" />
          </span>
          <MetricTrack metric="ram" label="Runner memory utilization against configured limit" value={ram.used} limit={ram.limit} format={bytes} />
        </div>
        : <>{ram.used === null ? "—" : bytes(ram.used)} <small className="muted">No limit set</small></>],
      ["Configured memory", ram.limit !== null ? ram.configured : "No limit set"],
      ...(enforcement
        ? [["Limit enforcement", <Badge label={enforcement.label} tone={enforcement.tone} title={enforcement.title} />] as [string, ReactNode]] : []),
      ["Ephemeral storage used / limit", formatUsage(pod.ephemeralBytes, pod.ephemeralLimitBytes, bytes)],
      ["Outbound rate", pod.egressBytesPerSecond === null ? "Unknown" : `${bytes(pod.egressBytesPerSecond)}/s`],
    ]),
    section("Container", [
      ["Pool", pool.name], ["Queue", pool.queue], ["Region", pod.region], ["Runner", runner.name],
      ["Pod state", pod.status || "Not created yet"], ["Container status", container.status ?? (container.ready ? "Ready" : pod.id ? "Unready" : "Not created yet")],
      ["Restarts", count(container.restarts)], ["Exit code", count(container.exitCode)],
      ["First seen", <LocalTime value={pod.firstSeenAt} />], ["Pool last observed", <LocalTime value={pool.lastObservedAt} />],
      ["Release", runner.release || "Unknown"], ["Image digest", runner.digest ?? "Unknown"],
      ["Runner ID", runner.id], ["Pod ID", pod.id || "Not assigned"], ["Container", container.name], ["Container ID", container.id || "Not assigned"],
    ]),
    ...(pod.containers.length > 1 ? [section("Pod containers", pod.containers.map((entry) => [
      entry.name,
      <>
        <Badge label={entry.ready ? "Ready" : (entry.status ?? "Unready")} tone={entry.ready ? "good" : "critical"} />
        {" "}· Restarts: {count(entry.restarts)}
        {entry.exitCode !== null ? ` · Exit ${entry.exitCode}` : ""}
      </>,
    ]))] : []),
    // The runner's own report: job code can change it, so it is labelled and nothing else uses it.
    ...(pod.reported ? [section("Reported by the runner", [
      ["Reported", <LocalTime value={pod.reported.receivedAt} />],
      ...(pod.reported.limitEnforcement
        ? [["Limit enforcement", formatLimitEnforcement(pod.reported.limitEnforcement)] as [string, ReactNode]] : []),
      ["Current job peak RAM", pod.reported.job?.peakMemoryBytes == null ? "No current job" : bytes(pod.reported.job.peakMemoryBytes)],
      ["Current job CPU", pod.reported.job?.cpuSeconds == null ? "No current job" : `${pod.reported.job.cpuSeconds.toFixed(1)} CPU-seconds`],
      [pod.reported.limitEnforcement === "supervisor" ? "Supervised job memory" : "Container memory", pod.reported.memoryBytes === null ? "Unknown" : bytes(pod.reported.memoryBytes)],
      ["Memory pressure", pod.reported.memoryPressure === null ? "Unknown" : `${pod.reported.memoryPressure}% (10 s)`],
      ["OOM kills", count(pod.reported.oomKills)],
      ["CPU throttled", pod.reported.throttledSeconds === null ? "Unknown" : `${pod.reported.throttledSeconds.toFixed(1)} s`],
      ["Builds directory", pod.reported.buildsBytes === null ? "Unknown" : bytes(pod.reported.buildsBytes)],
      ...(pod.reported.cleanupOutcome
        ? [["Post-job cleanup", pod.reported.cleanupOutcome === "ok" ? "Passed" : "Failed"] as [string, ReactNode]] : []),
      ...(pod.reported.postCleanupBytes !== undefined && pod.reported.postCleanupBytes !== null
        ? [["Post-cleanup disk", bytes(pod.reported.postCleanupBytes)] as [string, ReactNode]] : []),
      ...(pod.reported.ephemeralUsedBytes !== undefined && pod.reported.ephemeralUsedBytes !== null
        ? [["Ephemeral disk (runner)", bytes(pod.reported.ephemeralUsedBytes)] as [string, ReactNode]] : []),
      ["Left running after jobs", pod.reported.leftovers.length ? pod.reported.leftovers.join(", ") : "Nothing"],
    ])] : []),
  ];
  return <>{currentJobBanner}{sections}{viewLogs && pod.id !== "" && <RunnerLogs runnerId={runner.id} pod={pod.id} container={container.name} />}</>;
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { runnerDetailLabels } from "./dashboard-labels.ts";
import { Badge, formatUsage, JobLink, LifecycleBadge, LimitAttentionBadge, LocalTime, MetricTrack, runnerResourceReadings, Stat } from "./fleet-view.tsx";
import {
  bytes, cores, count, displayAgent, downloadTextFile, formatDuration, resolveRowLifecycle,
  runnerLimitEnforcement, type ContainerRow,
} from "./fleet-model.ts";
import { fetchJson } from "./queries.ts";
import type { RunningJobView } from "./jobs-model.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { InfoTip, MissingDash } from "./ui/info-tip.tsx";

const logWindows = [
  { id: "15m", label: "Last 15 minutes", ms: 15 * 60_000 },
  { id: "1h", label: "Last 1 hour", ms: 60 * 60_000 },
  { id: "6h", label: "Last 6 hours", ms: 6 * 60 * 60_000 },
  { id: "24h", label: "Last 24 hours", ms: 24 * 60 * 60_000 },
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

type SectionEntry = [string, ReactNode] | [string, ReactNode, string];

function section(title: string, entries: SectionEntry[], extra?: ReactNode) {
  return <section key={title} className="dialog-section">
    <h3>{title}</h3>
    <dl className="dialog-data">{entries.map(([label, value, help]) => <Stat key={label} label={label} help={help}>{value}</Stat>)}</dl>
    {extra}
  </section>;
}

function formatManagerRunnerState(state: string): string {
  switch (state) {
    case "creating": return "Creating runner";
    case "starting": return "Starting";
    case "running":
    case "active": return "Running";
    case "draining":
    case "retiring": return "Shutting down";
    case "stopped":
    case "retired": return "Stopped";
    case "failed": return "Failed";
    default: return state ? state.replace(/[-_]+/g, " ") : "—";
  }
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
        setMessage(mode === "tail" ? `Live: refreshing every 5 seconds · updated ${new Date().toLocaleTimeString()}` : "");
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
        {runnerDetailLabels.liveLogsLabel}
      </label>
      <div className="dashboard-page-actions log-actions icon-group icon-group-card">
        {logs === null
          ? <ActionButton icon="logs" type="submit" variant="default" disabled={loading}>Show recent logs</ActionButton>
          : <IconButton icon="refresh" type="submit" size="card" label="Refresh logs" tooltip="Refresh logs" disabled={loading} busy={loading} />}
        {nextOffset !== null && <IconButton icon="clock" size="card" label="Load older logs" tooltip="Load older" disabled={loading} onClick={() => {
          setAutoTail(false);
          void readLogs("older");
        }} />}
        {hasLines && logs && <>
          <IconButton icon="copy" size="card" label="Copy logs" tooltip="Copy logs"
            onClick={() => void navigator.clipboard?.writeText(logs).then(() => setMessage("Copied logs.")).catch(() => {})} />
          <IconButton icon="download" size="card" label="Download log file" tooltip="Download .log" onClick={() => {
            downloadTextFile(`${runnerId}-${container}.log`, logs, "text/plain;charset=utf-8");
            setMessage("Downloaded log file.");
          }} />
        </>}
      </div>
    </form>
    {message && <p className="muted" role="status">{message}</p>}
    {logs !== null && <pre className="logs">{logs}</pre>}
  </section>;
}

function formatLimitEnforcement(mode: "cgroup-v2" | "supervisor" | "none"): string {
  switch (mode) {
    case "cgroup-v2": return "Enforced by Linux";
    case "supervisor": return "Enforced by runner";
    case "none": return "Not enforced (Bunny's maximum applies)";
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

  const technicalDetails = <details className="technical-details">
    <summary>{runnerDetailLabels.technicalDetails}</summary>
    <dl className="dialog-data">
      <Stat label="Runner ID">{runner.id}</Stat>
      <Stat label="Pod ID">{pod.id || "Not assigned"}</Stat>
      <Stat label="Container">{container.name}</Stat>
      <Stat label="Container ID">{container.id || "Not assigned"}</Stat>
    </dl>
  </details>;

  const sections = [
    section("Status & Buildkite agent", [
      ["Status", <LifecycleBadge lifecycle={lifecycle} />],
      ...(lifecycle.detail ? [["Status detail", lifecycle.detail] as SectionEntry] : []),
      ...(lifecycle.stale && lifecycle.lastSeenAt !== null
        ? [["Last checked", <LocalTime value={lifecycle.lastSeenAt} />] as SectionEntry] : []),
      ["MagicKites status", formatManagerRunnerState(runner.state)],
      ["Activity", agent?.activity === "busy" ? "Running job" : agent?.activity === "idle" ? "Idle" : lifecycle.state === "Status unavailable" ? <MissingDash reason="Status unavailable" /> : "Not active"],
      ["Current job", currentJob ? <JobLink job={currentJob} /> : agent?.activity === "busy" ? "Job details unavailable" : lifecycle.state === "Status unavailable" ? <MissingDash reason="Status unavailable" /> : "Idle"],
      ["Job started", currentJob?.startedAt ? <><LocalTime value={currentJob.startedAt} /> ({formatDuration(Date.now() - currentJob.startedAt)})</> : <LocalTime value={null} />],
      ["Paused", agent?.paused == null ? <MissingDash reason="Buildkite didn't report this" /> : agent.paused ? "Yes" : "No"],
      ["Agent ID", agent?.id ?? <MissingDash reason="Not connected to Buildkite" />],
    ]),
    section(runnerDetailLabels.resourcesHeading, [
      [runnerDetailLabels.cpuUsedLimit, cpu.limit !== null
        ? <div className="runner-metric">
          <span className="runner-metric-value">
            {formatUsage(cpu.used, cpu.limit, cores)}
            <LimitAttentionBadge ratio={cpu.ratio} metric="cpu" />
          </span>
          <MetricTrack metric="cpu" label="Runner CPU use compared to limit" value={cpu.used} limit={cpu.limit} format={cores} />
        </div>
        : <>{cpu.used === null ? "—" : cores(cpu.used)} <small className="muted">No limit set</small></>],
      [runnerDetailLabels.cpuLimit, cpu.limit !== null ? cpu.configured : "No limit set"],
      [runnerDetailLabels.memoryUsedLimit, ram.limit !== null
        ? <div className="runner-metric">
          <span className="runner-metric-value">
            {formatUsage(ram.used, ram.limit, bytes)}
            <LimitAttentionBadge ratio={ram.ratio} metric="ram" />
          </span>
          <MetricTrack metric="ram" label="Runner memory use compared to limit" value={ram.used} limit={ram.limit} format={bytes} />
        </div>
        : <>{ram.used === null ? "—" : bytes(ram.used)} <small className="muted">No limit set</small></>],
      [runnerDetailLabels.memoryLimit, ram.limit !== null ? ram.configured : "No limit set"],
      ...(enforcement
        ? [["Limit enforcement", <Badge label={enforcement.label} tone={enforcement.tone} title={enforcement.title} />] as SectionEntry] : []),
      [runnerDetailLabels.tempDiskUsedLimit, <>
        {formatUsage(pod.ephemeralBytes, pod.ephemeralLimitBytes, bytes)}
        {pod.containers.length > 1 && <>{" "}<small className="muted">(Bunny figure — not the sum of all services)</small></>}
      </>, runnerDetailLabels.tempDiskTooltip],
      [runnerDetailLabels.dataSentOut, pod.egressBytesPerSecond === null ? <MissingDash reason="Not reported by Bunny" /> : `${bytes(pod.egressBytesPerSecond)}/s`, runnerDetailLabels.dataSentOutTooltip],
    ]),
    section(runnerDetailLabels.runnerHeading, [
      ["Pool", pool.name], ["Queue", pool.queue], ["Region", pod.region], ["Runner", runner.name],
      [runnerDetailLabels.runnerState, pod.status || "Not created yet"],
      [runnerDetailLabels.status, container.status ?? (container.ready ? "Ready" : pod.id ? "Not ready" : "Not created yet")],
      ["Restarts", count(container.restarts)],
      [runnerDetailLabels.lastExitCode, count(container.exitCode), runnerDetailLabels.lastExitCodeTooltip],
      ["First seen", <LocalTime value={pod.firstSeenAt} />],
      [runnerDetailLabels.poolLastChecked, <LocalTime value={pool.lastObservedAt} />],
      [runnerDetailLabels.version, runner.release || <MissingDash reason="Buildkite didn't report a version" />],
      [runnerDetailLabels.runnerImageId, runner.digest ?? <MissingDash reason="Not reported" />, runnerDetailLabels.runnerImageIdTooltip],
    ], technicalDetails),
    ...(pod.containers.length > 1 ? [section(runnerDetailLabels.servicesHeading, pod.containers.map((entry): SectionEntry => [
      entry.name,
      <>
        <Badge label={entry.ready ? "Ready" : (entry.status ?? "Not ready")} tone={entry.ready ? "good" : "critical"} />
        {" "}· Restarts: {count(entry.restarts)}
        {entry.exitCode !== null ? ` · Exit ${entry.exitCode}` : ""}
      </>,
    ]))] : []),
    // The runner's own report: job code can change it, so it is labelled and nothing else uses it.
    ...(pod.reported ? [section(runnerDetailLabels.reportedHeading, [
      ["Reported", <LocalTime value={pod.reported.receivedAt} />],
      ...(pod.reported.limitEnforcement
        ? [["Limit enforcement", formatLimitEnforcement(pod.reported.limitEnforcement)] as SectionEntry] : []),
      [runnerDetailLabels.jobPeakMemory, pod.reported.job?.peakMemoryBytes == null ? "No current job" : bytes(pod.reported.job.peakMemoryBytes)],
      [runnerDetailLabels.jobCpuTime, pod.reported.job?.cpuSeconds == null ? "No current job" : `${pod.reported.job.cpuSeconds.toFixed(1)} CPU-seconds`],
      [pod.reported.limitEnforcement === "supervisor" ? runnerDetailLabels.jobMemoryInUse : runnerDetailLabels.runnerMemoryInUse, pod.reported.memoryBytes === null ? <MissingDash reason="Not reported by the runner" /> : bytes(pod.reported.memoryBytes)],
      [runnerDetailLabels.memoryUse10s, pod.reported.memoryPressure === null ? <MissingDash reason="Not reported by the runner" /> : `${pod.reported.memoryPressure}%`],
      [runnerDetailLabels.oomStops, count(pod.reported.oomKills), runnerDetailLabels.oomStopsTooltip],
      [runnerDetailLabels.cpuSlowed, pod.reported.throttledSeconds === null ? <MissingDash reason="Not reported by the runner" /> : `${pod.reported.throttledSeconds.toFixed(1)} s`, runnerDetailLabels.cpuSlowedTooltip],
      [runnerDetailLabels.buildFilesSize, pod.reported.buildsBytes === null ? <MissingDash reason="Not reported by the runner" /> : bytes(pod.reported.buildsBytes)],
      ...(pod.reported.cleanupOutcome
        ? [["Post-job cleanup", pod.reported.cleanupOutcome === "ok" ? "Passed" : "Failed"] as SectionEntry] : []),
      ...(pod.reported.postCleanupBytes !== undefined && pod.reported.postCleanupBytes !== null
        ? [["Post-cleanup disk", bytes(pod.reported.postCleanupBytes)] as SectionEntry] : []),
      ...(pod.reported.ephemeralUsedBytes !== undefined && pod.reported.ephemeralUsedBytes !== null
        ? [["Temporary disk (runner)", bytes(pod.reported.ephemeralUsedBytes), runnerDetailLabels.runnerTempDiskTooltip] as SectionEntry] : []),
      [runnerDetailLabels.leftRunning, pod.reported.leftovers.length ? pod.reported.leftovers.join(", ") : "Nothing"],
    ])] : []),
  ];
  return <>{currentJobBanner}{sections}{viewLogs && pod.id !== "" && <RunnerLogs runnerId={runner.id} pod={pod.id} container={container.name} />}</>;
}

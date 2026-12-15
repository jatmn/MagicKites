import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge, formatUsage, JobLink, LocalTime, runnerResourceReadings, Stat, stateStyles } from "./fleet-view.tsx";
import { bytes, cores, count, type ContainerRow } from "./fleet-model.ts";
import { fetchJson } from "./queries.ts";
import { Button } from "./ui/button.tsx";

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
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => () => inFlight.current?.abort(), []);
  async function readLogs() {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLogs(null);
    setMessage("Loading logs…");
    try {
      const params = new URLSearchParams({ limit: "200", pod, container });
      const { items } = await fetchJson<{ items: Array<{ timestamp: string; pod: string | null; container: string | null; message: string }> }>(
        `/v1/runners/${encodeURIComponent(runnerId)}/logs?${params}`, controller.signal);
      if (controller.signal.aborted) return;
      setMessage("");
      setLogs(items.length
        ? items.map(({ timestamp, pod, container, message }) => `${timestamp} ${pod ?? ""} ${container ?? ""} ${message}`).join("\n")
        : "No log lines in the last 15 minutes.");
    } catch {
      if (!controller.signal.aborted) setMessage("Logs are unavailable right now.");
    }
  }
  return <section className="dialog-section">
    <h3>Logs</h3>
    <div className="dashboard-page-actions">
      <Button onClick={() => void readLogs()}>{logs === null ? "Show recent logs" : "Refresh logs"}</Button>
      {logs && <Button type="button" onClick={() => void navigator.clipboard?.writeText(logs).then(() => setMessage("Copied logs.")).catch(() => {})}>Copy logs</Button>}
    </div>
    {message && <p className="muted" role="status">{message}</p>}
    {logs !== null && <pre className="logs">{logs}</pre>}
  </section>;
}

export function RunnerDetail({ row, viewLogs }: { row: ContainerRow; viewLogs: boolean }) {
  const { pool, runner, pod, agent, container } = row;
  const agentState = pod.agent === "unknown" ? "Unknown" : row.state;
  const currentJob = agent?.job;
  const { cpu, ram } = runnerResourceReadings(row);

  const sections = [
    section("Buildkite agent", [
      ["Status", <Badge label={agentState} tone={stateStyles[agentState]} />],
      ["Activity", agent?.activity === "busy" ? "Busy" : agent?.activity === "idle" ? "Idle" : "Unknown"],
      ["Current job", currentJob ? <JobLink job={currentJob} /> : agent?.activity === "idle" ? "No current job" : "Unknown"],
      ["Job started", <LocalTime value={currentJob?.startedAt ?? null} />],
      ["Paused", agent?.paused == null ? "Unknown" : agent.paused ? "Yes" : "No"],
      ["Agent ID", agent?.id ?? "Unknown"],
    ]),
    section("Pod resources", [
      ["CPU used / Bunny ceiling", formatUsage(cpu.used, cpu.ceiling, cores)],
      ["Configured CPU", cpu.configured],
      ["RAM used / Bunny ceiling", formatUsage(ram.used, ram.ceiling, bytes)],
      ["Configured RAM", ram.configured],
      ["Ephemeral storage used / limit", formatUsage(pod.ephemeralBytes, pod.ephemeralLimitBytes, bytes)],
      ["Outbound rate", pod.egressBytesPerSecond === null ? "Unknown" : `${bytes(pod.egressBytesPerSecond)}/s`],
    ]),
    section("Container", [
      ["Pool", pool.name], ["Queue", pool.queue], ["Region", pod.region], ["Runner", runner.name],
      ["Pod state", pod.status], ["Container status", container.status ?? (container.ready ? "Ready" : "Unready")],
      ["Restarts", count(container.restarts)], ["Exit code", count(container.exitCode)],
      ["First seen", <LocalTime value={pod.firstSeenAt} />], ["Pool last observed", <LocalTime value={pool.lastObservedAt} />],
      ["Release", runner.release || "Unknown"], ["Image digest", runner.digest ?? "Unknown"],
      ["Runner ID", runner.id], ["Pod ID", pod.id], ["Container", container.name], ["Container ID", container.id],
    ]),
    // The runner's own report: job code can change it, so it is labelled and nothing else uses it.
    ...(pod.reported ? [section("Reported by the runner", [
      ["Reported", <LocalTime value={pod.reported.receivedAt} />],
      ["Current job peak RAM", pod.reported.job?.peakMemoryBytes == null ? "No current job" : bytes(pod.reported.job.peakMemoryBytes)],
      ["Current job CPU", pod.reported.job?.cpuSeconds == null ? "No current job" : `${pod.reported.job.cpuSeconds.toFixed(1)} CPU-seconds`],
      ["Container memory", pod.reported.memoryBytes === null ? "Unknown" : bytes(pod.reported.memoryBytes)],
      ["Memory pressure", pod.reported.memoryPressure === null ? "Unknown" : `${pod.reported.memoryPressure}% (10 s)`],
      ["OOM kills", count(pod.reported.oomKills)],
      ["CPU throttled", pod.reported.throttledSeconds === null ? "Unknown" : `${pod.reported.throttledSeconds.toFixed(1)} s`],
      ["Builds directory", pod.reported.buildsBytes === null ? "Unknown" : bytes(pod.reported.buildsBytes)],
      ["Left running after jobs", pod.reported.leftovers.length ? pod.reported.leftovers.join(", ") : "Nothing"],
    ])] : []),
  ];
  return <>{sections}{viewLogs && <RunnerLogs runnerId={runner.id} pod={pod.id} container={container.name} />}</>;
}

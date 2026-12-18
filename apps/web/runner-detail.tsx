import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { runnerDetailLabels } from "./dashboard-labels.ts";
import {
  Badge,
  JobLink,
  LifecycleBadge,
  LocalTime,
  RestartDetail,
  LimitAttentionBadge,
  runnerResourceReadings,
  Stat,
} from "./fleet-view.tsx";
import {
  runnerSizeLabel,
  displayAgent,
  downloadTextFile,
  resolveRowLifecycle,
  runnerLimitEnforcement,
  runnerVersion,
  type ContainerRow,
  usageMeter,
} from "./fleet-model.ts";
import { fetchJson } from "./queries.ts";
import type { RunningJobView } from "./jobs-model.ts";
import {
  ActionButton,
  Button,
  Checkbox,
  EmptyState,
  IconButton,
  Input,
  Label,
  NativeSelect,
  PageHeader,
  PageShell,
  StatCard,
  StatCardGrid,
  TechnicalDetails,
  UtilizationGauge,
} from "./ui/index.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { MissingDash } from "./ui/info-tip.tsx";
import {
  formatUsage,
  bytes,
  cores,
  count,
  formatDuration,
  numericTime,
} from "./format.ts";

const logWindows = [
  { id: "15m", label: "Last 15 minutes", ms: 15 * 60_000 },
  { id: "1h", label: "Last 1 hour", ms: 60 * 60_000 },
  { id: "6h", label: "Last 6 hours", ms: 6 * 60 * 60_000 },
  { id: "24h", label: "Last 24 hours", ms: 24 * 60 * 60_000 },
] as const;
type LogWindowId = (typeof logWindows)[number]["id"];
const logLimits = ["200", "500", "1000"] as const;
type LogLimit = (typeof logLimits)[number];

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
  return items
    .map(
      ({ timestamp, pod, container, message }) =>
        `${timestamp} ${pod ?? ""} ${container ?? ""} ${message}`,
    )
    .join("\n");
}

type SectionEntry = [string, ReactNode] | [string, ReactNode, string];

const detailsClasses =
  "mt-2.5 grid gap-x-4 gap-y-3 min-[28rem]:grid-cols-2 [&_dt]:text-[length:var(--text-xs)] [&_dt]:text-[var(--muted)] [&_dd]:mt-0.5 [&_dd]:text-[length:var(--text-sm)] [&_dd]:text-[var(--ink)] [&_dd]:tabular-nums [&_dd]:wrap-anywhere";

function section(title: string, entries: SectionEntry[], extra?: ReactNode) {
  return (
    <section key={title} className="mt-4 border-t border-[var(--border)] pt-4">
      <h3>{title}</h3>
      <dl className={detailsClasses}>
        {entries.map(([label, value, help]) => (
          <Stat key={label} label={label} help={help}>
            {value}
          </Stat>
        ))}
      </dl>
      {extra}
    </section>
  );
}

/** Logs are scoped to a runner's container, read on demand, and dropped on close. */
function RunnerLogs({
  runnerId,
  pod,
  container,
}: {
  runnerId: string;
  pod: string;
  container: string;
}) {
  const [message, setMessage] = useState("");
  const [logs, setLogs] = useState<string | null>(null);
  const [hasLines, setHasLines] = useState(false);
  const [search, setSearch] = useState("");
  const [windowId, setWindowId] = useState<LogWindowId>("15m");
  const [limit, setLimit] = useState<LogLimit>("200");
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [autoTail, setAutoTail] = useState(false);
  const [loading, setLoading] = useState(false);
  const appliedQueryRef = useRef<AppliedLogQuery>({
    search: "",
    windowId: "15m",
    limit: "200",
  });
  const hasStartedLoadRef = useRef(false);
  const hasLinesRef = useRef(false);
  const nextOffsetRef = useRef<number | null>(null);
  const anchorRef = useRef<{ from: number; to: number } | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const tailTimer = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );

  useEffect(
    () => () => {
      inFlight.current?.abort();
      inFlight.current = null;
      clearInterval(tailTimer.current);
    },
    [],
  );

  const readLogs = useCallback(
    async (
      mode: "fresh" | "older" | "tail" = "fresh",
      queryOverride?: AppliedLogQuery,
    ) => {
      if (mode === "tail" && document.hidden) return;
      if (mode === "fresh") hasStartedLoadRef.current = true;
      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;
      const query = queryOverride ?? appliedQueryRef.current;
      if (queryOverride) appliedQueryRef.current = queryOverride;
      const selectedWindow =
        logWindows.find((entry) => entry.id === query.windowId) ??
        logWindows[0];
      let from: number;
      let to: number;
      let offset = 0;
      if (
        mode === "older" &&
        nextOffsetRef.current !== null &&
        anchorRef.current
      ) {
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
            setLogs((current) =>
              current && alreadyHasLines
                ? `${current}\n${olderText}`
                : olderText,
            );
            hasLinesRef.current = true;
            setHasLines(true);
            setMessage(
              `Loaded ${items.length} older ${items.length === 1 ? "line" : "lines"}.`,
            );
          } else {
            setMessage("No older log lines in this window.");
          }
        } else {
          setMessage(
            mode === "tail"
              ? `Live: refreshing every 5 seconds · updated ${numericTime.format(new Date())}`
              : "",
          );
          if (items.length) {
            setLogs(formatLogLines(items));
            hasLinesRef.current = true;
            setHasLines(true);
          } else {
            setLogs(
              `No log lines in ${selectedWindow.label.toLowerCase()}${trimmedSearch ? ` matching "${trimmedSearch}"` : ""}.`,
            );
            hasLinesRef.current = false;
            setHasLines(false);
          }
        }
      } catch {
        if (!controller.signal.aborted)
          setMessage("Couldn’t load logs. Try refreshing.");
      } finally {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setLoading(false);
        }
      }
    },
    [container, pod, runnerId],
  );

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

  return (
    <div className="grid gap-2">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void readLogs("fresh", { search: search.trim(), windowId, limit });
        }}
      >
        <Label>
          Search
          <Input
            type="search"
            value={search}
            maxLength={256}
            placeholder="Filter log lines…"
            onChange={(event) => setSearch(event.target.value)}
          />
        </Label>
        <Label>
          Window
          <NativeSelect
            value={windowId}
            onChange={(event) => setWindowId(event.target.value as LogWindowId)}
          >
            {logWindows.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </Label>
        <Label>
          Lines
          <NativeSelect
            value={limit}
            onChange={(event) => setLimit(event.target.value as LogLimit)}
          >
            {logLimits.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </NativeSelect>
        </Label>
        <Label>
          <Checkbox
            checked={autoTail}
            onCheckedChange={(checked) => {
              const enabled = checked === true;
              if (enabled && !hasStartedLoadRef.current) {
                void readLogs("fresh", {
                  search: search.trim(),
                  windowId,
                  limit,
                });
              }
              setAutoTail(enabled);
            }}
          />
          {runnerDetailLabels.liveLogsLabel}
        </Label>
        <div className="flex flex-wrap gap-2">
          {logs === null ? (
            <ActionButton
              icon="logs"
              type="submit"
              variant="default"
              disabled={loading}
            >
              Show recent logs
            </ActionButton>
          ) : (
            <IconButton
              icon="refresh"
              type="submit"
              size="card"
              label="Refresh logs"
              tooltip="Refresh logs"
              disabled={loading}
              busy={loading}
            />
          )}
          {nextOffset !== null && (
            <Button
              disabled={loading}
              onClick={() => {
                setAutoTail(false);
                void readLogs("older");
              }}
            >
              Load older logs
            </Button>
          )}
          {hasLines && logs && (
            <>
              <Button
                onClick={() =>
                  void navigator.clipboard
                    ?.writeText(logs)
                    .then(() => setMessage("Copied logs."))
                    .catch(() => {})
                }
              >
                Copy logs
              </Button>
              <IconButton
                icon="download"
                size="card"
                label="Download log file"
                tooltip="Download .log"
                onClick={() => {
                  downloadTextFile(
                    `${runnerId}-${container}.log`,
                    logs,
                    "text/plain;charset=utf-8",
                  );
                  setMessage("Downloaded log file.");
                }}
              />
            </>
          )}
        </div>
      </form>
      {message && <EmptyState message={message} />}
      {logs !== null && (
        <pre className="max-h-96 overflow-auto text-[length:var(--text-xs)] break-words whitespace-pre-wrap">
          {logs}
        </pre>
      )}
    </div>
  );
}

function UsageWithGauge({
  label,
  used,
  limit,
  format,
  children,
}: {
  label: string;
  used: number | null;
  limit: number | null;
  format: (value: number | null) => string;
  children?: ReactNode;
}) {
  const meter = usageMeter(label, used, limit, format);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      {meter && <UtilizationGauge size="sm" {...meter} />}
      {formatUsage(used, limit, format)}
      {children}
    </span>
  );
}

function formatLimitEnforcement(
  mode: "cgroup-v2" | "supervisor" | "none",
): string {
  switch (mode) {
    case "cgroup-v2":
      return "Enforced by Linux";
    case "supervisor":
      return "Enforced by runner";
    case "none":
      return "Not enforced (Bunny's maximum applies)";
  }
}

export function RunnerDetail({
  row,
  viewLogs,
  liveJob,
}: {
  row: ContainerRow;
  viewLogs: boolean;
  liveJob?: RunningJobView | undefined;
}) {
  const { pool, runner, pod, container } = row;
  const lifecycle = resolveRowLifecycle(row);
  const agent = displayAgent(row);
  const currentJob = liveJob ?? agent?.job;
  const { cpu, ram } = runnerResourceReadings(row);
  const enforcement = runnerLimitEnforcement(row);

  const staleJob = !liveJob && lifecycle.stale;
  const jobLabel = staleJob ? "Last known job" : "Current job";
  function resourceCard(
    label: string,
    metric: "cpu" | "ram",
    reading: typeof cpu,
  ) {
    const kind = reading.podMaximum ? "Bunny maximum" : "Limit";
    const format = metric === "cpu" ? cores : bytes;
    const meter = usageMeter(
      `${label} use`,
      reading.used,
      reading.limit,
      format,
    );
    return (
      <StatCard
        label={label}
        value={format(reading.used)}
        utilization={meter}
        detail={meter ? meter.valueText : kind + " " + reading.configured}
        tone={
          reading.ratio !== null && reading.ratio > 0.9
            ? "attention"
            : "default"
        }
        help={
          reading.ratio === null
            ? "Bunny hasn’t reported usage yet."
            : kind + " " + reading.configured + "."
        }
      />
    );
  }
  return (
    <PageShell
      header={
        <PageHeader
          title={row.worker}
          as="h2"
          status={<LifecycleBadge lifecycle={lifecycle} />}
          breadcrumbs={[
            { label: "Runners", href: "#/runners" },
            { label: "Details" },
          ]}
          actions={
            <Button asChild size="sm">
              <a href={dashboardHref({ section: "pools", poolId: pool.id })}>
                {pool.name}
              </a>
            </Button>
          }
        />
      }
    >
      {lifecycle.detail && <EmptyState message={lifecycle.detail} />}
      <StatCardGrid>
        <StatCard
          label={jobLabel}
          value={
            currentJob ? (
              <JobLink job={currentJob} source={liveJob?.source} />
            ) : lifecycle.state === "Idle" && !lifecycle.stale ? (
              "No current job"
            ) : (
              "—"
            )
          }
          detail={
            liveJob
              ? liveJob.pipelineName +
                (liveJob.buildNumber ? " #" + liveJob.buildNumber : "")
              : currentJob?.startedAt && !staleJob
                ? formatDuration(
                    Math.max(0, Date.now() - currentJob.startedAt),
                  ) + " elapsed"
                : !currentJob && lifecycle.state !== "Idle"
                  ? "No job reported"
                  : undefined
          }
        />
        {resourceCard("CPU", "cpu", cpu)}
        {resourceCard("Memory", "ram", ram)}
        <StatCard
          label="Version"
          value={runnerVersion(runner) || "—"}
          detail={runnerVersion(runner) ? undefined : "No version recorded"}
        />
      </StatCardGrid>
      {enforcement?.status === "not-enforced" && (
        <EmptyState tone="unavailable" message={enforcement.detail} />
      )}
      <TechnicalDetails>
        <RunnerDiagnostics row={row} liveJob={liveJob} />
      </TechnicalDetails>
      {viewLogs && pod.id !== "" && (
        <TechnicalDetails label="Logs">
          <RunnerLogs
            runnerId={runner.id}
            pod={pod.id}
            container={container.name}
          />
        </TechnicalDetails>
      )}
    </PageShell>
  );
}

export function RunnerDiagnostics({
  row,
  liveJob,
}: {
  row: ContainerRow;
  liveJob?: RunningJobView | undefined;
}) {
  const { pool, runner, pod, container } = row;
  const lifecycle = resolveRowLifecycle(row);
  const agent = displayAgent(row);
  const { cpu, ram } = runnerResourceReadings(row);
  const enforcement = runnerLimitEnforcement(row);
  const job = liveJob ?? agent?.job;
  const technicalDetails = (
    <>
      <dl className={detailsClasses}>
        <Stat label="Size">{runnerSizeLabel(row)}</Stat>
        <Stat label="Runner ID">{runner.id}</Stat>
        <Stat label="Pod ID">{pod.id || "Not assigned"}</Stat>
        <Stat label={runnerDetailLabels.runnerState}>
          {pod.status || "Not created yet"}
        </Stat>
        <Stat label="Container">{container.name}</Stat>
        <Stat label={runnerDetailLabels.status}>
          {container.status ??
            (container.ready
              ? "Ready"
              : pod.id
                ? "Not ready"
                : "Not created yet")}
        </Stat>
        <Stat label="Container ID">{container.id || "Not assigned"}</Stat>
      </dl>
    </>
  );

  const sections = [
    section("Status & Buildkite agent", [
      ["Status", <LifecycleBadge lifecycle={lifecycle} />],
      ...(lifecycle.detail
        ? [["Status detail", lifecycle.detail] as SectionEntry]
        : []),
      ...(lifecycle.stale && lifecycle.lastSeenAt !== null
        ? [
            [
              "Last checked",
              <LocalTime value={lifecycle.lastSeenAt} />,
            ] as SectionEntry,
          ]
        : []),
      ...(job
        ? [
            ["Job ID", job.id] as SectionEntry,
            ["Started", <LocalTime value={job.startedAt} />] as SectionEntry,
          ]
        : []),
      ...(liveJob?.repository
        ? [["Repository", liveJob.repository] as SectionEntry]
        : []),
      [
        "Paused",
        agent?.paused == null
          ? "Not reported by Buildkite"
          : agent.paused
            ? "Yes"
            : "No",
      ],
      ["Agent ID", agent?.id ?? "Not reported by Buildkite"],
    ]),
    section(runnerDetailLabels.resourcesHeading, [
      [
        runnerDetailLabels.cpuUsedLimit,
        <UsageWithGauge
          key="cpu"
          label="CPU use"
          used={cpu.used}
          limit={cpu.limit}
          format={cores}
        >
          <LimitAttentionBadge ratio={cpu.ratio} metric="cpu" />
        </UsageWithGauge>,
      ],
      [runnerDetailLabels.cpuLimit, cpu.configured],
      [
        runnerDetailLabels.memoryUsedLimit,
        <UsageWithGauge
          key="memory"
          label="Memory use"
          used={ram.used}
          limit={ram.limit}
          format={bytes}
        >
          <LimitAttentionBadge ratio={ram.ratio} metric="ram" />
        </UsageWithGauge>,
      ],
      [runnerDetailLabels.memoryLimit, ram.configured],
      ...(enforcement
        ? [
            [
              "Limit enforcement",
              <Badge
                label={
                  enforcement.status === "unverified"
                    ? "Awaiting limit report"
                    : enforcement.label
                }
                tone={enforcement.tone}
                title={enforcement.title}
              />,
            ] as SectionEntry,
          ]
        : []),
      [
        runnerDetailLabels.tempDiskUsedLimit,
        <UsageWithGauge
          key="disk"
          label="Temporary disk use"
          used={pod.ephemeralBytes}
          limit={pod.ephemeralLimitBytes}
          format={bytes}
        >
          {pod.containers.length > 1 && (
            <small className="text-[var(--muted)]">
              (Bunny figure — not the sum of all services)
            </small>
          )}
        </UsageWithGauge>,
        runnerDetailLabels.tempDiskTooltip,
      ],
      [
        runnerDetailLabels.dataSentOut,
        pod.egressBytesPerSecond === null ? (
          <MissingDash reason="Not reported by Bunny" />
        ) : (
          `${bytes(pod.egressBytesPerSecond)}/s`
        ),
        runnerDetailLabels.dataSentOutTooltip,
      ],
    ]),
    section(
      runnerDetailLabels.runnerHeading,
      [
        ["Pool", pool.name],
        ["Queue", pool.queue],
        ["Region", pod.region],
        ["Runner", runner.name],
        [
          "Restarts",
          <>
            {container.restarts === null
              ? "Not reported"
              : count(container.restarts)}{" "}
            <RestartDetail container={container} />
          </>,
        ],
        [
          runnerDetailLabels.lastExitCode,
          count(container.exitCode),
          runnerDetailLabels.lastExitCodeTooltip,
        ],
        ["First seen", <LocalTime value={pod.firstSeenAt} />],
        [
          runnerDetailLabels.poolLastChecked,
          <LocalTime value={pool.lastObservedAt} />,
        ],
        [
          runnerDetailLabels.version,
          runnerVersion(runner) || "Version not recorded",
        ],
        [
          runnerDetailLabels.runnerImageId,
          runner.digest ?? <MissingDash reason="Not reported" />,
          runnerDetailLabels.runnerImageIdTooltip,
        ],
      ],
      technicalDetails,
    ),
    ...(pod.containers.length > 1
      ? [
          section(
            runnerDetailLabels.servicesHeading,
            pod.containers.map((entry): SectionEntry => [
              entry.name,
              <>
                <Badge
                  label={entry.ready ? "Ready" : (entry.status ?? "Not ready")}
                  tone={entry.ready ? "good" : "critical"}
                />{" "}
                · Restarts: {count(entry.restarts)}
                <RestartDetail container={entry} />
                {entry.exitCode !== null ? ` · Exit ${entry.exitCode}` : ""}
              </>,
            ]),
          ),
        ]
      : []),
    // The runner's own report: job code can change it, so it is labelled and nothing else uses it.
    ...(pod.reported
      ? [
          section(runnerDetailLabels.reportedHeading, [
            ["Reported", <LocalTime value={pod.reported.receivedAt} />],
            ...(pod.reported.limitEnforcement
              ? [
                  [
                    "Limit enforcement",
                    formatLimitEnforcement(pod.reported.limitEnforcement),
                  ] as SectionEntry,
                ]
              : []),
            [
              runnerDetailLabels.jobPeakMemory,
              pod.reported.job?.peakMemoryBytes == null
                ? "No current job"
                : bytes(pod.reported.job.peakMemoryBytes),
            ],
            [
              runnerDetailLabels.jobCpuTime,
              pod.reported.job?.cpuSeconds == null
                ? "No current job"
                : `${pod.reported.job.cpuSeconds.toFixed(1)} CPU-seconds`,
            ],
            [
              pod.reported.limitEnforcement === "supervisor"
                ? runnerDetailLabels.jobMemoryInUse
                : runnerDetailLabels.runnerMemoryInUse,
              pod.reported.memoryBytes === null ? (
                <MissingDash reason="Not reported by the runner" />
              ) : (
                bytes(pod.reported.memoryBytes)
              ),
            ],
            [
              runnerDetailLabels.memoryUse10s,
              pod.reported.memoryPressure === null ? (
                <MissingDash reason="Not reported by the runner" />
              ) : (
                `${pod.reported.memoryPressure}%`
              ),
            ],
            [
              runnerDetailLabels.oomStops,
              count(pod.reported.oomKills),
              runnerDetailLabels.oomStopsTooltip,
            ],
            [
              runnerDetailLabels.cpuSlowed,
              pod.reported.throttledSeconds === null ? (
                <MissingDash reason="Not reported by the runner" />
              ) : (
                `${pod.reported.throttledSeconds.toFixed(1)} s`
              ),
              runnerDetailLabels.cpuSlowedTooltip,
            ],
            [
              runnerDetailLabels.buildFilesSize,
              pod.reported.buildsBytes === null ? (
                <MissingDash reason="Not reported by the runner" />
              ) : (
                bytes(pod.reported.buildsBytes)
              ),
            ],
            ...(pod.reported.cleanupOutcome
              ? [
                  [
                    "Post-job cleanup",
                    pod.reported.cleanupOutcome === "ok" ? "Passed" : "Failed",
                  ] as SectionEntry,
                ]
              : []),
            ...(pod.reported.postCleanupBytes !== undefined &&
            pod.reported.postCleanupBytes !== null
              ? [
                  [
                    "Post-cleanup disk",
                    bytes(pod.reported.postCleanupBytes),
                  ] as SectionEntry,
                ]
              : []),
            ...(pod.reported.ephemeralUsedBytes !== undefined &&
            pod.reported.ephemeralUsedBytes !== null
              ? [
                  [
                    "Temporary disk (runner)",
                    bytes(pod.reported.ephemeralUsedBytes),
                    runnerDetailLabels.runnerTempDiskTooltip,
                  ] as SectionEntry,
                ]
              : []),
            [
              runnerDetailLabels.leftRunning,
              pod.reported.leftovers.length
                ? pod.reported.leftovers.join(", ")
                : "Nothing",
            ],
          ]),
        ]
      : []),
  ];
  return <>{sections}</>;
}

import { bytesPerMiB } from "../../packages/control/store/runner-resources.ts";
import { Component, createRef, useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { flexRender, getCoreRowModel, getFilteredRowModel, getSortedRowModel, useReactTable, type ColumnDef, type Row } from "@tanstack/react-table";
import { describePolicyIssues } from "../../packages/control/activity/policy.ts";
import { describeInventoryFailure } from "./activity-model.ts";
import {
  bytes, compareContainers, containerStatusLabel, cores, count, filterContainers, metricFraction, poolOverview, safeJobUrl,
  type ContainerRow, type Filters, type FleetResponse, type Job, type Pool, type RunnerState, type SortField,
} from "./fleet-model.ts";
import { dashboardHref } from "./dashboard-navigation.ts";
import { Button } from "./ui/button.tsx";
import { Card, CardTitle } from "./ui/card.tsx";

export const stateStyles: Record<RunnerState, string> = {
  Busy: "active", Idle: "good", Connected: "good", Paused: "attention",
  Draining: "attention", Offline: "inactive", "Not registered": "attention", Unknown: "",
};
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

export function formatUsage(value: number | null, limit: number | null, format: (n: number | null) => string) {
  const formatted = `${format(value)} / ${format(limit)}`;
  return value !== null && limit !== null && limit > 0 ? `${formatted} (${percent.format(value / limit)})` : formatted;
}

export function Badge({ label, tone }: { label: string; tone?: string }) {
  return <span className={tone ? `badge ${tone}` : "badge"}>{label}</span>;
}

export function LocalTime({ value }: { value: number | null }) {
  if (value === null || !Number.isFinite(new Date(value).getTime())) return "Unknown";
  return <time dateTime={new Date(value).toISOString()}>{dateTime.format(value)}</time>;
}

export function Stat({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

function MetricTrack({ metric, label, value, limit, format }: {
  metric: "cpu" | "ram" | "jobs"; label: string; value: number | null; limit: number | null;
  format: (n: number | null) => string;
}) {
  const fraction = metricFraction(value, limit);
  return fraction === null ? <span className="metric-track metric-track-unknown" aria-hidden="true" />
    : <meter className="metric-track" data-metric={metric} min={0} max={1} value={fraction}
      aria-label={label} aria-valuetext={`${format(value)} of ${format(limit)}`} />;
}

function TotalCard({ title, value, details, chart }: {
  title: string; value: string; details: Record<string, string>; chart?: ReactNode;
}) {
  return <article className="total">
    <h2>{title}</h2>
    <p className="total-value">{value}</p>
    {chart}
    <dl>{Object.entries(details).map(([label, value]) => <Stat key={label} label={label}>{value}</Stat>)}</dl>
  </article>;
}

export function FleetTotals({ values }: { values: FleetResponse["totals"] }) {
  return <>
    <TotalCard title="Ready pods" value={count(values.readyPods)} details={{
      "Desired runners": count(values.desiredRunners),
      "In flight": count(values.inFlightRunners),
      ...(values.desiredRunners !== null && values.desiredRunners !== values.inFlightRunners
        ? { Capacity: values.inFlightRunners < values.desiredRunners ? "Below target" : "Above target" } : {}),
      ...(values.observedRunners !== values.inFlightRunners ? { "Observed runners": count(values.observedRunners) } : {}),
      ...(values.drainingRunners !== 0 ? { Draining: count(values.drainingRunners) } : {}),
    }} />
    <TotalCard title="Connected agents" value={count(values.connectedAgents)}
      chart={<MetricTrack metric="jobs" label="Busy share of connected agents" value={values.busyAgents}
        limit={values.connectedAgents} format={count} />} details={{
      Busy: count(values.busyAgents), Idle: count(values.idleAgents),
      ...(values.pausedAgents !== 0 ? { Paused: count(values.pausedAgents) } : {}),
      ...(values.unregisteredPods !== 0 ? { "Unregistered pods": count(values.unregisteredPods) } : {}),
    }} />
    <TotalCard title="CPU in use" value={cores(values.cpuCores)}
      chart={<MetricTrack metric="cpu" label="Fleet CPU utilization" value={values.cpuCores} limit={values.cpuLimitCores} format={cores} />}
      details={{ "Allocated": cores(values.cpuLimitCores) }} />
    <TotalCard title="Memory in use" value={bytes(values.ramBytes)}
      chart={<MetricTrack metric="ram" label="Fleet memory utilization" value={values.ramBytes} limit={values.ramLimitBytes} format={bytes} />}
      details={{ "Allocated": bytes(values.ramLimitBytes) }} />
  </>;
}

export function JobLink({ job }: { job: Job }) {
  const href = safeJobUrl(job.webUrl);
  return href
    ? <a className="job-link" href={href} target="_blank" rel="noopener noreferrer">{job.label || "Open job in Buildkite"}</a>
    : job.label || "Job label unavailable";
}

function JobContent({ agent }: { agent: Pick<NonNullable<ContainerRow["agent"]>, "job" | "activity"> | null }) {
  if (agent?.job) return <JobLink job={agent.job} />;
  if (agent?.activity === "busy") return "Job details unavailable";
  if (agent?.activity === "idle") return "No current job";
  return "Job status unavailable";
}

function QueueAgents({ agents }: { agents: NonNullable<Pool["queueAgents"]> }) {
  return <section className="queue-agents">
    <h4>Buildkite agents without a managed container</h4>
    <ul>{agents.map((agent) => {
      const state = agent.paused ? "Paused" : agent.activity === "busy" ? "Busy" : agent.activity === "idle" ? "Idle" : "Connected";
      const location = [agent.podId && `Pod ${agent.podId}`, agent.region && `Region ${agent.region}`].filter(Boolean);
      return <li key={agent.id}>
        <strong>{agent.name}</strong><Badge label={state} tone={stateStyles[state]} />
        {!agent.managed && <Badge label="Unmanaged" />}
        <small className="muted">{location.length ? location.join(" · ") : "Pod and region unavailable"}</small>
        <small className="muted">{agent.managed
          ? "Matches a managed app. Its container could not be confirmed."
          : "Bunny CPU and RAM readings are unavailable."}</small>
        <small>Current job: <JobContent agent={agent} /></small>
      </li>;
    })}</ul>
  </section>;
}

type PoolPowerState = { off: boolean; remaining: number };

/** The result of a pool power change. Turning on reports the scaling policy stored with the change. */
export async function powerChangeMessage(response: Response, turningOn: boolean): Promise<string> {
  if (response.status === 409) return "The pool changed. Review its latest state before trying again.";
  if (!response.ok) return "The manager could not change pool power.";
  if (!turningOn) return "Pool turned off. Follow its drain progress here.";
  const { scalingPolicy } = await response.json().catch(() => ({})) as { scalingPolicy?: unknown };
  if (scalingPolicy === "missing") return "Pool turned on. No scaling policy is saved, so no runners will start.";
  if (scalingPolicy === "invalid") return "Pool turned on. The saved scaling policy is invalid, so no runners will start.";
  return scalingPolicy === "saved" ? "Pool turned on. Saved settings apply." : "Pool turned on.";
}

export type PoolWithPower = Pool & { power?: PoolPowerState };
export type PowerChanges = ReadonlyMap<string, { pending: boolean; message: string }>;

interface PowerControls {
  changes: PowerChanges;
  allowed: (off: boolean) => boolean;
  change: (pool: PoolWithPower, off: boolean, revision: number) => void;
  gates: FleetResponse["runnerActions"];
}

function PoolPower({ pool, controls }: { pool: PoolWithPower; controls: PowerControls }) {
  const { power, revision } = pool;
  if (!power) return null;
  const { off, remaining } = power;
  const pending = controls.changes.get(pool.id);
  const blocked = !off || remaining <= 0 ? null : controls.gates?.writesEnabled === false
    ? "The manager will drain runners when provider writes are enabled."
    : controls.gates?.missingRetirementChecks.length ? "The manager needs verified retirement checks before it can drain this pool." : null;
  return <div className="pool-power">
    <p>{off
      ? remaining === 0 ? "Pool off. No managed runners remain." : `Pool off. Draining ${remaining} managed ${remaining === 1 ? "runner" : "runners"}.`
      : "Pool on."}</p>
    {blocked && <p className="notice" data-tone="warning">{blocked}</p>}
    {revision !== null && controls.allowed(off) && <>
      <Button variant={off ? "outline" : "destructive"} aria-label={`Turn pool ${pool.name} ${off ? "on" : "off"}`}
        disabled={pending?.pending === true} onClick={() => controls.change(pool, off, revision)}>
        {off ? "Turn pool on" : "Turn pool off"}
      </Button>
      <p className="muted" role="status">{pending?.message}</p>
    </>}
  </div>;
}

interface PoolActions {
  settings?: (pool: Pool) => void;
  configure?: (pool: Pool) => void;
  remove?: (pool: Pool) => void;
  deleting: ReadonlySet<string>;
  power: PowerControls;
}

export function PoolObservation({ pool, includeWarnings = false }: { pool: PoolWithPower; includeWarnings?: boolean }) {
  const observed = pool.status === "observed";
  const status = !observed ? "Containers unavailable" : pool.observed === 0 ? "No managed runners" : "Containers observed";
  return <span className="pool-badges">
    {pool.power?.off && <Badge tone={pool.power.remaining > 0 ? "attention" : "inactive"}
      label={pool.power.remaining > 0 ? "Draining" : "Off"} />}
    <Badge label={status} tone={observed ? undefined : "attention"} />
    {includeWarnings && pool.control?.policyNotice && <Badge tone="attention" label="Scaling configuration needs attention" />}
    {includeWarnings && pool.control?.inventoryFailure && <Badge tone="critical" label="Bunny inventory read failed" />}
  </span>;
}

const cpuPrecision = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

function configuredCpu(millis: number | undefined) {
  if (millis === undefined) return "Unset";
  const value = millis / 1_000;
  return `${cpuPrecision.format(value)} ${value === 1 ? "core" : "cores"}`;
}

function configuredMemory(mib: number | undefined) {
  return mib === undefined ? "Unset" : bytes(mib * bytesPerMiB);
}

export function runnerResourceReadings({ pool, runner, pod }: ContainerRow) {
  const ceilingCpu = pod.cpuLimitCores ?? pool.podCeiling.cpuMillis / 1_000;
  const ceilingMemory = pod.ramLimitBytes ?? pool.podCeiling.memoryBytes;
  return {
    cpu: { used: pod.cpuCores, ceiling: ceilingCpu, configured: configuredCpu(runner.resourceLimits?.cpuMillis) },
    ram: { used: pod.ramBytes, ceiling: ceilingMemory, configured: configuredMemory(runner.resourceLimits?.memoryMiB) },
  };
}

function RunnerResourceReading({ row, metric }: { row: ContainerRow; metric: "cpu" | "ram" }) {
  const { used, ceiling, configured } = runnerResourceReadings(row)[metric];
  const format = metric === "cpu" ? cores : bytes;
  return <div className="runner-metric" title={`Configured ${configured} · Bunny per pod ${format(ceiling)}`}>
    {format(used)}
    <MetricTrack metric={metric} label={metric === "cpu" ? "Runner CPU utilization" : "Runner memory utilization"}
      value={used} limit={ceiling} format={format} />
  </div>;
}

function SettingsNotice({ open, children }: { open?: () => void; children: ReactNode }) {
  return <div className="notice policy-notice" data-tone="warning">
    <p>{children}</p>
    {open && <Button onClick={open}>Open Settings</Button>}
  </div>;
}

function PoolCard({ pool, actions }: { pool: Pool; actions: PoolActions }) {
  const overview = poolOverview(pool);
  const { settings } = actions;
  const openSettings = settings && (() => settings(pool));
  const agents = pool.queueAgents;
  const connected = agents?.length ?? null;
  const busy = agents && agents.every(({ activity }) => activity !== "unknown")
    ? agents.filter(({ activity }) => activity === "busy").length : null;
  return <li className="pool-card">
    <div className="pool-heading"><h3>{pool.queue} · {pool.region}</h3><PoolObservation pool={pool} /></div>
    <dl className="pool-details">
      <Stat label="Desired runners">{count(pool.desired)}</Stat>
      <Stat label="In-flight runners">{count(pool.inFlight)}</Stat>
      <Stat label="Observed runners">{count(pool.observed)}</Stat>
      <Stat label="Queue agents busy / connected"><div className="pool-metric">
        {count(busy)} / {count(connected)}
        <MetricTrack metric="jobs" label="Busy share of this queue’s connected agents" value={busy} limit={connected} format={count} />
      </div></Stat>
      <Stat label="Managed CPU used / Bunny allocation"><div className="pool-metric">
        {formatUsage(overview.cpuCores, overview.cpuLimitCores, cores)}
        <small>Pool default {configuredCpu(pool.resourceLimits?.cpuMillis)}</small>
        <small>Bunny per pod {cores(pool.podCeiling.cpuMillis / 1_000)}</small>
        <MetricTrack metric="cpu" label="Pool CPU utilization" value={overview.cpuCores} limit={overview.cpuLimitCores} format={cores} />
      </div></Stat>
      <Stat label="Managed RAM used / Bunny allocation"><div className="pool-metric">
        {formatUsage(overview.ramBytes, overview.ramLimitBytes, bytes)}
        <small>Pool default {configuredMemory(pool.resourceLimits?.memoryMiB)}</small>
        <small>Bunny per pod {bytes(pool.podCeiling.memoryBytes)}</small>
        <MetricTrack metric="ram" label="Pool memory utilization" value={overview.ramBytes} limit={overview.ramLimitBytes} format={bytes} />
      </div></Stat>
      <Stat label="Last observed"><LocalTime value={pool.lastObservedAt} /></Stat>
    </dl>
    {pool.desired !== null && pool.inFlight !== pool.desired && <p className="notice">{pool.inFlight < pool.desired
      ? "In-flight runner count is below the scaling target."
      : "In-flight runner count is above the scaling target."}</p>}
    {pool.queueAgents === null && <p className="notice" data-tone="warning">Buildkite queue data is unavailable. Agent state, current jobs, and runner releases could not be confirmed.</p>}
    {pool.control?.policyNotice && <SettingsNotice
      // Only the fleet ceiling is set outside the pool's settings.
      open={pool.control.policyNotice.issues.some((issue) => issue !== "missing-fleet-ceiling") ? openSettings : undefined}>
      {describePolicyIssues(pool.control.policyNotice.issues)}
    </SettingsNotice>}
    {pool.capped && <SettingsNotice open={openSettings}>
      Scaling asks for {count(pool.capped.requested)} runners, but the pool’s operating maximum is {count(pool.capped.maximum)}.
    </SettingsNotice>}
    {pool.control?.inventoryFailure && <p className="notice" data-tone="error">{describeInventoryFailure(pool.control.inventoryFailure)}</p>}
    <PoolPower pool={pool} controls={actions.power} />
    <div className="pool-actions">
      {actions.settings && <Button onClick={() => actions.settings?.(pool)}>Settings</Button>}
      {actions.configure && <Button onClick={() => actions.configure?.(pool)}>Runner configuration</Button>}
      {actions.remove && pool.observed === 0 && pool.revision !== null &&
        <Button variant="destructive" disabled={actions.deleting.has(pool.id)} onClick={() => actions.remove?.(pool)}>Delete empty pool</Button>}
    </div>
    {overview.agentsWithoutContainer.length > 0 && <QueueAgents agents={overview.agentsWithoutContainer} />}
  </li>;
}

export function PoolsPanel({ pool, actions, writesEnabled, status }: {
  pool: Pool; actions: PoolActions; writesEnabled?: boolean; status: string;
}) {
  return <Card aria-labelledby="pools-heading">
    <div className="section-heading">
      <CardTitle id="pools-heading">Pool overview</CardTitle>
      <a href="#/pools">← All pools</a>
      {writesEnabled === false && <p className="muted">Provider writes are off</p>}
    </div>
    <p className="notice" role="status">{status}</p>
    <ul className="pools"><PoolCard key={pool.id} pool={pool} actions={actions} /></ul>
  </Card>;
}

const emptyFilters: Filters = { worker: "", pool: "", region: "", state: "", release: "" };
type Filter = Exclude<keyof Filters, "worker">;
type Choice = readonly [string, string];

const numericCollator = new Intl.Collator(undefined, { numeric: true });

function choices(entries: Iterable<Choice>): Choice[] {
  return [...new Map(entries)].sort((a, b) => numericCollator.compare(a[1], b[1]));
}

function choiceNames(values: Iterable<string>): Choice[] {
  return choices([...values].map((name) => [name, name]));
}

function AgentState({ row }: { row: ContainerRow }) {
  const { pod, state, container } = row;
  const warning = pod.agentStatusUnavailable ? "Buildkite status unavailable"
    : pod.agentAmbiguous ? "Multiple registrations claim this pod"
    : state === "Draining" && pod.agent === "unknown" ? "Agent registration unknown" : null;
  return <>
    <Badge label={state} tone={stateStyles[state]} />
    {warning && <small>{warning}</small>}
    {!container.ready && <small>{containerStatusLabel(container)}</small>}
  </>;
}

type RunnerRowsProps = { rows: Row<ContainerRow>[]; search: RefObject<HTMLInputElement | null> };
type RowFocus = { control: HTMLElement; rowKey: string };

class RunnerRows extends Component<RunnerRowsProps> {
  private readonly body = createRef<HTMLTableSectionElement>();

  // Read focus immediately before React mutates the table.
  getSnapshotBeforeUpdate(): RowFocus | null {
    const control = document.activeElement;
    if (!(control instanceof HTMLElement) || !this.body.current?.contains(control)) return null;
    const rowKey = control.closest("tr")?.dataset.rowKey;
    return rowKey === undefined ? null : { control, rowKey };
  }

  componentDidUpdate(_props: RunnerRowsProps, _state: unknown, focus: RowFocus | null) {
    if (!focus || focus.control.isConnected || document.activeElement !== document.body) return;
    const row = Array.from(this.body.current?.rows ?? []).find((entry) => entry.dataset.rowKey === focus.rowKey);
    const control = row?.querySelector<HTMLButtonElement>(".worker-button") ?? this.props.search.current;
    control?.focus({ preventScroll: true });
  }

  render() {
    return <tbody id="containers" ref={this.body}>{this.props.rows.map((row) => <tr key={row.id} data-row-key={row.id}>
      {row.getVisibleCells().map((cell) => <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>)}
    </tr>)}</tbody>;
  }
}

export type RunnerTableState = { filter: Filters; sort: { id: SortField; desc: boolean } };
export const initialRunnerTableState: RunnerTableState = { filter: emptyFilters, sort: { id: "worker", desc: false } };

export function RunnerTable({ rows, pools, completeCoverage, open, state, onChange }: {
  rows: ContainerRow[]; pools: readonly Pool[]; completeCoverage: boolean; open: (row: ContainerRow) => void;
  state: RunnerTableState; onChange: (state: RunnerTableState) => void;
}) {
  const { filter, sort } = state;
  const search = useRef<HTMLInputElement>(null);
  const setFilter = (filter: Filters) => onChange({ filter, sort });
  const setSort = (sort: RunnerTableState["sort"]) => onChange({ filter, sort });
  const sorting = useMemo(() => [sort], [sort]);
  const options = useMemo<Record<Filter, Choice[]>>(() => ({
    pool: choices(pools.map((pool) => [pool.id, pool.name])),
    region: choiceNames(rows.map((row) => row.pod.region)),
    state: choiceNames(rows.map((row) => row.state)),
    release: choiceNames(rows.map((row) => row.runner.release).filter(Boolean)),
  }), [pools, rows]);
  const activeFilter = useMemo(() => {
    const current = { ...filter };
    for (const key of Object.keys(options) as Filter[]) {
      if (!options[key].some(([value]) => value === current[key])) current[key] = "";
    }
    return current;
  }, [filter, options]);
  useEffect(() => {
    if ((Object.keys(filter) as Array<keyof Filters>).some((key) => filter[key] !== activeFilter[key])) setFilter(activeFilter);
  }, [activeFilter, filter]);

  const columns = useMemo(() => {
    const definitions: ColumnDef<ContainerRow>[] = [
      { id: "worker", accessorKey: "worker", header: "Worker", cell: ({ row: { original: row } }) => <>
        <Button className="worker-button" variant="ghost" aria-haspopup="dialog" onClick={() => open(row)}>{row.worker}</Button>
        <small><a href={dashboardHref({ section: "pools", poolId: row.pool.id })}>{row.pool.name}</a> · {row.pod.region}
          {row.pod.containers.length > 1 && ` · ${row.container.name}`}</small>
      </> },
      { id: "state", header: "State", cell: ({ row }) => <AgentState row={row.original} /> },
      { id: "job", header: "Current job", enableSorting: false, cell: ({ row }) => <JobContent agent={row.original.agent} /> },
      { id: "cpu", header: "CPU", cell: ({ row }) => <RunnerResourceReading row={row.original} metric="cpu" /> },
      { id: "ram", header: "RAM", cell: ({ row }) => <RunnerResourceReading row={row.original} metric="ram" /> },
      { id: "release", header: "Release", cell: ({ row }) => row.original.runner.release || "Unknown" },
    ];
    return definitions.map<ColumnDef<ContainerRow>>((column) => ({
      ...column,
      accessorFn: column.id === "worker" ? undefined : (row: ContainerRow) => row.key,
      enableGlobalFilter: column.id === "worker",
      sortingFn: (a, b) => {
        const comparison = compareContainers(a.original, b.original, sort.id, sort.desc ? "descending" : "ascending");
        // The domain comparator keeps unknown metrics last and worker ties ascending in either direction.
        return sort.desc ? -comparison : comparison;
      },
    }));
  }, [open, sort]);
  const table = useReactTable({
    data: rows,
    columns,
    state: { globalFilter: activeFilter, sorting },
    autoResetPageIndex: false,
    globalFilterFn: (row, _id, value: Filters) => filterContainers(row.original, value),
    getRowId: (row) => row.key,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });
  const visible = table.getRowModel().rows;
  const labels: Record<Filter, string> = { pool: "Pool", region: "Region", state: "State", release: "Release" };
  return <Card className="runner-table" aria-labelledby="runners-heading">
    <div className="section-heading">
      <CardTitle id="runners-heading">Runners</CardTitle>
      <p className="muted" role="status">{rows.length > 0 || completeCoverage
        ? `${count(visible.length)} of ${count(rows.length)} observed` : "Observations unavailable"}</p>
    </div>
    <div className="filters" hidden={!rows.length}>
      <label className="search">Worker name
        <input id="worker-search" ref={search} type="search" placeholder="Search workers" autoComplete="off"
          value={filter.worker} onChange={(event) => setFilter({ ...filter, worker: event.target.value })} />
      </label>
      {(Object.keys(labels) as Filter[]).filter((key) => options[key].length > 1 || activeFilter[key]).map((key) => <label key={key}>{labels[key]}
        <select value={activeFilter[key]} onChange={(event) => setFilter({ ...filter, [key]: event.target.value })}>
          <option value="">All {`${key}s`}</option>
          {options[key].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>)}
    </div>
    <div className="table-wrap" hidden={rows.length === 0} tabIndex={0} role="region" aria-label="Runner containers table">
      <table>
        <thead>{table.getHeaderGroups().map(({ id, headers }) => <tr key={id}>{headers.map((header) =>
          <th key={header.id} scope="col" aria-sort={header.column.id === sort.id ? sort.desc ? "descending" : "ascending" : undefined}>
            {header.column.getCanSort()
              ? <button type="button" onClick={() => setSort({ id: header.column.id as SortField, desc: sort.id === header.column.id && !sort.desc })}>
                {flexRender(header.column.columnDef.header, header.getContext())}
              </button>
              : flexRender(header.column.columnDef.header, header.getContext())}
          </th>)}</tr>)}</thead>
        <RunnerRows rows={visible} search={search} />
      </table>
    </div>
    {!visible.length && <div className="empty" role="status">
      <strong>{rows.length ? "No containers match these filters."
        : completeCoverage ? "No runners observed."
        : "Container observations are unavailable for some pools."}</strong>
      {rows.length > 0 ? <Button onClick={() => {
        search.current?.focus();
        setFilter(emptyFilters);
      }}>Clear filters</Button>
        : <p>{completeCoverage ? <a href="#/pools">Check pool status and scaling</a> : "Use Refresh to retry observations."}</p>}
    </div>}
  </Card>;
}

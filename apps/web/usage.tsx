import { Fragment, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import {
  coveragePercent, describeBudgetStanding, describeForecast, formatMicrodollars, parseDollars, recentMonths, type BudgetView,
} from "./usage-model.ts";
import { Button } from "./ui/button.tsx";
import { AnalyticsDashboard } from "./history.tsx";
import { CardTitle } from "./ui/card.tsx";

interface Totals {
  coreHours: number;
  ramGbHours: number;
  ramBlockHours: number;
  egressGb: number;
  runnerHours: number;
  expectedPodMinutes: number;
  completePodMinutes: number;
  unpricedPodMinutes: number;
  cost: { cpu: number; ram: number; egress: number; total: number };
}

interface UsageResponse {
  period: { start: number; end: number; current: boolean };
  estimate: {
    through: number;
    totals: Totals;
    pools: Array<{ poolId: string } & Totals>;
    complete: boolean;
    forecast: { monthEndMicrodollars: number; lookbackDays: number } | null;
    forecastUnavailable: "too-early" | "insufficient-coverage" | "unpriced" | null;
    source: "unverified" | "validated-estimate";
    measured: boolean;
    lastCollectedAt: number | null;
  };
  rateCards: Array<{ effectiveFrom: number; cpuCoreHour: number; ramBlockHour: number; egressGb: number }>;
  provider: { monthlyCost: number | null; apps: number; observedAt: number | null; note: string };
  assumptions: string[];
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

type Reload = (message?: string) => void;
interface Editor {
  session: EditorSession;
  reload: Reload;
  active: () => boolean;
}

const dollars = (value: number | null) => value === null ? "" : String(value / 1_000_000);
const field = (fields: FormData, name: string) => String(fields.get(name) ?? "");

function RateCard({ cards, periodStart, editor }: {
  cards: UsageResponse["rateCards"]; periodStart: number; editor: Editor;
}) {
  const [status, setStatus] = useState("");
  const now = Date.now();
  const latest = cards.filter(({ effectiveFrom }) => effectiveFrom <= now).at(-1);
  const next = cards.find(({ effectiveFrom }) => effectiveFrom > now);
  const describe = (card: UsageResponse["rateCards"][number]) =>
    `${formatMicrodollars(card.cpuCoreHour)} per core-hour, ${formatMicrodollars(card.ramBlockHour)} per 64 MB block-hour, ${formatMicrodollars(card.egressGb)} per GB egress`;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const values = {
      cpuCoreHour: parseDollars(field(fields, "cpuCoreHour")),
      ramBlockHour: parseDollars(field(fields, "ramBlockHour")),
      egressGb: parseDollars(field(fields, "egressGb")),
    };
    if (Object.values(values).some((value) => value === null)) {
      setStatus("Enter each price in dollars, for example 0.02.");
      return;
    }
    const card = { ...values, ...(fields.has("fromMonthStart") ? { effectiveFrom: periodStart } : {}) };
    const saved = await send("/v1/rate-card", editor.session, "PUT", card).catch(() => null);
    if (!editor.active()) return;
    if (saved?.ok) return editor.reload("Rate card added.");
    setStatus(saved?.status === 409 ? "A rate card already starts at that time."
      : saved ? await failure(saved) : "The manager didn't answer.");
  }

  return <div className="settings-form">
    <h3>Rate card</h3>
    <p className="muted">{latest
      ? `In effect since ${dateTime.format(latest.effectiveFrom)}: ${describe(latest)}.`
      : "No rate card in effect, so usage isn't priced. Enter Bunny's current prices."}</p>
    {next && <p className="muted">From {dateTime.format(next.effectiveFrom)}: {describe(next)}.</p>}
    {editor.session.capabilities.installation.includes("edit-budget-policy") && <>
      <form className="settings-actions" onSubmit={(event) => void save(event)}>
        <label>USD per core-hour<input name="cpuCoreHour" inputMode="decimal" required placeholder="0.02" /></label>
        <label>USD per 64 MB block-hour<input name="ramBlockHour" inputMode="decimal" required placeholder="0.0005" /></label>
        <label>USD per GB egress<input name="egressGb" inputMode="decimal" required placeholder="0.01" /></label>
        <label>Price all of {new Date(periodStart).toISOString().slice(0, 7)}
          <input type="checkbox" name="fromMonthStart" />
          <small className="muted">Otherwise the card starts at the current hour.</small>
        </label>
        <Button type="submit" variant="default">Add rate card</Button>
      </form>
      <p className="muted" role="status">{status}</p>
    </>}
  </div>;
}

function BudgetEditor({ budget, editor }: { budget: BudgetView; editor: Editor }) {
  const [confirmed, setConfirmed] = useState(false);
  const [status, setStatus] = useState("");
  const poolId = budget.scope.kind === "pool" ? budget.scope.poolId : null;
  const fleet = poolId === null;
  const path = fleet ? "/v1/budgets/fleet" : `/v1/budgets/pools/${encodeURIComponent(poolId)}`;
  const capabilities = fleet ? editor.session.capabilities.installation : editor.session.capabilities.pool;
  const state = budget.hold ? `${budget.hold.mode} hold` : budget.policy.limitMicrodollars === null ? "no budget" : budget.policy.mode;

  async function releaseHold() {
    if (!confirmed) {
      setStatus("Tick the box to confirm you have checked the spend and the schedule.");
      return;
    }
    const sent = await send(`${path}/release-hold`, editor.session, "POST", {
      confirmed: true, policyRevision: budget.policy.revision, holdGeneration: budget.holdGeneration,
    }).catch(() => null);
    if (!editor.active()) return;
    const reasons: Record<string, string> = {
      "still-exhausted": "Spend is still at the limit; raise the budget first.",
      "usage-unavailable": "Usage isn't current yet; try again once it is measured.",
      conflict: "The budget changed; it has been reloaded.",
    };
    if (sent?.ok) return editor.reload("Hold released. The next pass resumes the schedule.");
    const error = sent ? (await sent.clone().json().catch(() => ({})) as { error?: string }).error : undefined;
    if (!editor.active()) return;
    if (error === "conflict") return editor.reload(reasons.conflict);
    setStatus((error && reasons[error]) ?? (sent ? await failure(sent) : "The manager didn't answer."));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const optional = (name: string) => field(fields, name).trim() === "" ? null : parseDollars(field(fields, name));
    const values = {
      limitMicrodollars: optional("limit"), reserveMicrodollars: parseDollars(field(fields, "reserve") || "0"),
      warningMicrodollars: optional("warning"), runnerAllowanceMicrodollars: fleet ? parseDollars(field(fields, "allowance") || "0") : 0,
    };
    const bad = ["limit", "warning"].some((name) => field(fields, name).trim() !== "" && optional(name) === null)
      || values.reserveMicrodollars === null || values.runnerAllowanceMicrodollars === null;
    if (bad) {
      setStatus("Enter amounts in dollars, for example 250 or 0.05.");
      return;
    }
    const saved = await send(path, editor.session, "PUT", {
      revision: budget.policy.revision, mode: field(fields, "mode"), ...values,
    }).catch(() => null);
    if (!editor.active()) return;
    if (saved?.ok) return editor.reload("Budget saved. The control loop evaluates it now.");
    if (saved?.status === 409) return editor.reload("Someone else changed this budget; it has been reloaded.");
    setStatus(saved ? await failure(saved) : "The manager didn't answer.");
  }

  return <div className="budget">
    <h4>{fleet ? "Fleet (every pool)" : `Pool ${poolId}`} · {state}</h4>
    <p>{describeBudgetStanding(budget)}</p>
    {budget.usageStatus === "fresh" && budget.usage && budget.policy.limitMicrodollars !== null && budget.policy.limitMicrodollars > 0 && <label>
      Budget used · {number.format(budget.usage.spendMicrodollars / budget.policy.limitMicrodollars * 100)}%
      <meter min={0} max={budget.policy.limitMicrodollars} value={Math.min(budget.usage.spendMicrodollars, budget.policy.limitMicrodollars)} />
    </label>}
    {budget.hold && capabilities.includes("release-hold") && <>
      <label>I checked the spend and the runners that will start
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
      </label>
      <Button onClick={() => void releaseHold()}>Release hold</Button>
    </>}
    {capabilities.includes("edit-budget-policy") && <form className="settings-actions" onSubmit={(event) => void save(event)}>
      <label>When exhausted<select name="mode" defaultValue={budget.policy.mode}>
        <option value="warn">Warn only</option><option value="block">Block new runners</option><option value="shutdown">Drain and shut down</option>
      </select></label>
      <label>Monthly limit (USD)<input name="limit" inputMode="decimal" defaultValue={dollars(budget.policy.limitMicrodollars)}
        placeholder="none" /><small className="muted">Blank for no limit.</small></label>
      <label>Safety reserve (USD)<input name="reserve" inputMode="decimal" defaultValue={dollars(budget.policy.reserveMicrodollars)} /></label>
      <label>Warn at (USD)<input name="warning" inputMode="decimal" defaultValue={dollars(budget.policy.warningMicrodollars)}
        placeholder="at the limit" /><small className="muted">Blank warns at the limit.</small></label>
      {fleet && <label>Reserve per new runner (USD)
        <input name="allowance" inputMode="decimal" defaultValue={dollars(budget.policy.runnerAllowanceMicrodollars)} />
        <small className="muted">Held until usage measures the runner.</small>
      </label>}
      <Button type="submit" variant="default">Save budget</Button>
    </form>}
    <p className="muted" role="status">{status}</p>
  </div>;
}

function Budgets({ budgets, pool, editor }: { budgets: BudgetView[] | null; pool: string; editor: Editor }) {
  const visible = budgets?.filter(({ scope }) => scope.kind === "fleet" || !pool || scope.poolId === pool);
  return <div className="settings-form">
    <h3>Budgets</h3>
    {visible ? visible.length ? visible.map((budget) => <BudgetEditor budget={budget} editor={editor}
      key={budget.scope.kind === "fleet" ? "fleet" : `pool:${budget.scope.poolId}`} />)
      : <p className="muted">No budgets you can see.</p>
      : <p className="muted">Budgets are unavailable right now.</p>}
  </div>;
}

function UsageRow({ name, totals }: { name: string; totals: Totals }) {
  const cost = (value: number) => totals.completePodMinutes === 0 || totals.unpricedPodMinutes >= totals.completePodMinutes ? "—" : formatMicrodollars(value);
  return <tr>
    <th scope="row">{name}</th>
    {[number.format(totals.runnerHours), number.format(totals.coreHours), number.format(totals.ramGbHours),
      number.format(totals.egressGb), formatMicrodollars(totals.cost.cpu), formatMicrodollars(totals.cost.ram),
      formatMicrodollars(totals.cost.egress), formatMicrodollars(totals.cost.total)].map((text, index) =>
      <td key={index}>{text}</td>)}
  </tr>;
}

function UsageDetails({ data, budgets, pool, editor, dirty }: {
  data: UsageResponse; budgets: BudgetView[] | null; pool: string; editor: Editor; dirty: () => void;
}) {
  const { estimate, provider } = data;
  const { totals } = estimate;
  const coverage = coveragePercent(totals);
  const monthCost = totals.completePodMinutes === 0 ? "No cost measurements yet"
    : totals.unpricedPodMinutes >= totals.completePodMinutes
    ? "Set a rate card to price measured usage"
    : `${formatMicrodollars(totals.cost.total)}${totals.unpricedPodMinutes
      ? ` · ${number.format(totals.unpricedPodMinutes / 60)} runner-hours not priced (no rate card)` : ""}`;
  const summary = [
    [data.period.current ? "Estimated month to date" : "Estimated month total", monthCost],
    ...(data.period.current ? [["Forecast", totals.completePodMinutes ? describeForecast(estimate) : "No forecast without cost measurements"]] : []),
    ["Usage through", estimate.measured ? dateTime.format(estimate.through) : "Nothing measured yet"],
    ["Measured", coverage === null ? "No runners this month" : `${coverage}% of runner minutes${estimate.complete ? "" : " · gaps are not priced"}`],
    ["Bunny monthly cost", provider.monthlyCost === null ? "No samples"
      : `${number.format(provider.monthlyCost)} across ${provider.apps} app${provider.apps === 1 ? "" : "s"}`],
    ["Estimate", estimate.source === "validated-estimate" ? "Checked against Bunny's charges in the pilot" : "Not yet checked against Bunny's charges"],
  ];
  return <div onInput={dirty}>
    <dl className="usage-summary">{summary.map(([term, value]) =>
      <Fragment key={term}><dt>{term}</dt><dd>{value}</dd></Fragment>)}</dl>
    {totals.expectedPodMinutes > 0 && <div className="table-wrap" tabIndex={0} role="region" aria-label="Usage by pool">
      <table>
        <thead><tr>
          {["Scope", "Runner-hours", "Core-hours", "Memory GB-hours", "Egress GB", "CPU", "Memory", "Egress", "Total"].map((label) =>
            <th key={label} scope="col">{label}</th>)}
        </tr></thead>
        <tbody>
          {estimate.pools.map((entry) => <UsageRow key={entry.poolId} name={entry.poolId} totals={entry} />)}
          {estimate.pools.length !== 1 && <UsageRow name="All shown pools" totals={totals} />}
        </tbody>
      </table>
    </div>}
    <Budgets budgets={budgets} pool={pool} editor={editor} />
    <details><summary>How this is estimated</summary><p className="muted">{provider.note}</p>
      <ul>{data.assumptions.map((text) => <li key={text}>{text}</li>)}</ul>
    </details>
    <RateCard cards={data.rateCards} periodStart={data.period.start} editor={editor} />
  </div>;
}

/** Usage refreshes in the background only while nobody is editing the current response. */
export function createUsage(container: HTMLElement) {
  const root = createRoot(container);
  let session: EditorSession | null = null;
  let pools: readonly { id: string; name: string }[] = [];
  let months: string[] = [];
  let month = "";
  let pool = "";
  let status = "";
  let report: { data: UsageResponse; budgets: BudgetView[] | null; pool: string } | null = null;
  let request = 0;
  let accessGeneration = 0;
  let renderKey = 0;
  let foreground = 0;
  let dirty = false;
  let active = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const editing = () => dirty || container.querySelector(".settings-form:focus-within") !== null;

  function render() {
    if (!session) return;
    const lifetime = accessGeneration;
    const editor: Editor = {
      session, active: () => accessGeneration === lifetime,
      reload: (message) => { if (accessGeneration === lifetime) void load(message); },
    };
    root.render(<>
      <CardTitle>Usage</CardTitle>
      <div className="filters">
        <label>Month (UTC)<select value={month} onChange={(event) => { month = event.target.value; void load(); }}>
          {months.map((month) => <option key={month}>{month}</option>)}
        </select></label>
        <label>Pool<select value={pool} onChange={(event) => { pool = event.target.value; void load(); }}>
          <option value="">All pools</option>
          {pools.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
      </div>
      <p className="muted" role="status">{status}</p>
      {active && report && report.pool === pool && new Date(report.data.period.start).toISOString().slice(0, 7) === month && <AnalyticsDashboard pools={pools} active canSeeCost
        billing={{ from: report.data.period.start, to: Math.min(Math.floor(Date.now() / 60_000) * 60_000, report.data.period.end), pool: report.pool }} />}
      {report && <UsageDetails key={renderKey} {...report} editor={editor} dirty={() => { dirty = true; }} />}
    </>);
  }

  async function load(message = "", background = false) {
    if (background && foreground) return;
    const current = ++request;
    const scope = pool;
    if (!background) {
      foreground = current;
      status = "Loading…";
      render();
    }
    const params = new URLSearchParams({ month });
    if (scope) params.set("pool", scope);
    try {
      const result = await queries.fetchQuery({
        queryKey: ["manager-usage", current],
        queryFn: async ({ signal }) => {
          const data = await fetchJson<UsageResponse>(`/v1/usage?${params}`, signal);
          const budgets = await fetchJson<{ budgets: BudgetView[] }>("/v1/budgets", signal).catch(() => null);
          return { data, budgets: budgets?.budgets ?? null, pool: scope };
        },
      });
      if (current !== request || (background && editing())) return;
      report = result;
      renderKey++;
      dirty = false;
      status = message || (result.data.estimate.lastCollectedAt
        ? `Last collected ${dateTime.format(result.data.estimate.lastCollectedAt)}` : "");
      render();
    } catch {
      if (current !== request || (background && editing())) return;
      status = "Usage is unavailable right now.";
      render();
    } finally {
      if (foreground === current) foreground = 0;
    }
  }

  function refresh() {
    if (!container.hidden && session && !editing()) void load("", true);
  }

  return {
    refresh,
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      render();
    },
    show(next: EditorSession, choices: typeof pools) {
      const allowed = next.capabilities.installation.includes("view-usage") || next.capabilities.pool.includes("view-usage");
      if (!allowed) {
        this.hide();
        return;
      }
      session = next;
      pools = choices;
      months = recentMonths(Date.now());
      if (!months.includes(month)) month = months[0]!;
      if (!pools.some(({ id }) => id === pool)) pool = "";
      container.hidden = false;
      void load();
      clearInterval(timer);
      timer = setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
    },
    hide() {
      clearInterval(timer);
      request++;
      accessGeneration++;
      foreground = 0;
      dirty = false;
      session = null;
      report = null;
      status = "";
      container.hidden = true;
      queries.removeQueries({ queryKey: ["manager-usage"] });
      root.render(null);
    },
  };
}

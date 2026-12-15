import { useEffect, useId, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import { dashboardHref, usageTabs, type UsageTab } from "./dashboard-navigation.ts";
import { DialogHeading } from "./dialog-view.tsx";
import { Badge } from "./fleet-view.tsx";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import {
  activeRateCard, buildUsageCsv, buildUsageJson, computeBudgetRunway, coveragePercent, dailyBurnRate,
  describeBudgetStanding, detectSpendAnomaly, formatMicrodollars, parseDollars, recentMonths, regionalEgress,
  regionalEgressForCode, type BudgetView, type PoolJobInsightsView, type SpendAnomaly,
} from "./usage-model.ts";
import { Button } from "./ui/button.tsx";
import { AnalyticsDashboard } from "./history.tsx";
import { CardTitle } from "./ui/card.tsx";

export interface UsageResponse {
  period: { start: number; end: number; current: boolean };
  estimate: {
    through: number;
    totals: UsageTotals;
    pools: Array<{ poolId: string } & UsageTotals>;
    regions?: Array<{ region: string } & UsageTotals>;
    days?: Array<{ dayStart: number } & UsageTotals>;
    complete: boolean;
    forecast: { monthEndMicrodollars: number; lookbackDays: number; dailyAverageMicrodollars?: number } | null;
    forecastUnavailable: "too-early" | "insufficient-coverage" | "unpriced" | null;
    source: "unverified" | "validated-estimate";
    measured: boolean;
    lastCollectedAt: number | null;
  };
  rateCards: Array<{ effectiveFrom: number; cpuCoreHour: number; ramBlockHour: number; egressGb: number }>;
  provider: { monthlyCost: number | null; apps: number; observedAt: number | null; note: string };
  jobInsights?: {
    source: "runner-reported";
    windowDays: number;
    from: number;
    to: number;
    pools: PoolJobInsightsView[];
  };
  assumptions: string[];
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const amount = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthName = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

/** Where a save's result shows once the page has reloaded. */
type Section = "budgets" | "rate-card";
type Notice = { section: Section; text: string };
/** Reload after a write. `unread` replaces the message when the page can't be read back. */
type Reload = (message?: string, section?: Section, unread?: string) => void;
interface Editor {
  session: EditorSession;
  reload: Reload;
  active: () => boolean;
  /** A closed dialog discards its edits, so background refreshes can resume. */
  discard: () => void;
}
type RateCardView = UsageResponse["rateCards"][number];
type Errors = Partial<Record<string, string>>;

const dollars = (value: number | null) => value === null ? "" : String(value / 1_000_000);
const field = (fields: FormData, name: string) => String(fields.get(name) ?? "");
const runnerHours = (minutes: number) => `${number.format(minutes / 60)} runner-hour${minutes === 60 ? "" : "s"}`;
const dollarHint = "Enter an amount in dollars, for example 250 or 0.05.";

/** A modal editor kept inside the usage panel, so background refreshes see it as an edit in progress. */
function UsageDialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  return <dialog ref={dialog} className="settings-dialog" aria-labelledby={heading} onClose={close}>
    <DialogHeading id={heading} close={() => dialog.current?.close()} cancel>{title}</DialogHeading>
    {children}
  </dialog>;
}

function MoneyField({ label, hint, error, ...input }: ComponentProps<"input"> & { label: string; hint?: string; error?: string }) {
  const id = useId();
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    <input id={id} inputMode="decimal" autoComplete="off" aria-invalid={error ? true : undefined} aria-describedby={describedBy} {...input} />
    {hint && <p className="muted field-hint" id={`${id}-hint`}>{hint}</p>}
    {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
  </div>;
}

function SaveFooter({ label, status, inDialog = true }: { label: string; status: string; inDialog?: boolean }) {
  return <div className={inDialog ? "form-footer dialog-footer" : "form-footer"}>
    <Button type="submit" variant="default">{label}</Button>
    <p className="notice" role="status" data-tone="error">{status}</p>
  </div>;
}

/** A save's result after the page reloads, brought into view where the edit started. */
function SavedNotice({ text }: { text: string }) {
  const target = useRef<HTMLParagraphElement>(null);
  useEffect(() => { target.current?.focus(); }, []);
  return <p className="notice" role="status" tabIndex={-1} ref={target}>{text}</p>;
}

function Prices({ card }: { card: RateCardView }) {
  return <dl className="price-list">
    <div><dt>CPU, per core-hour</dt><dd>{formatMicrodollars(card.cpuCoreHour)}</dd></div>
    <div><dt>Memory, per 64 MB block-hour</dt><dd>{formatMicrodollars(card.ramBlockHour)}</dd></div>
    <div><dt>Egress, per GB</dt><dd>{formatMicrodollars(card.egressGb)}</dd></div>
  </dl>;
}

function RateCardForm({ periodStart, hasExistingCards, editor, inDialog = true, dirty }: {
  periodStart: number; hasExistingCards: boolean; editor: Editor; inDialog?: boolean; dirty?: () => void;
}) {
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const formRef = useRef<HTMLFormElement>(null);

  function prefillDefaults() {
    const form = formRef.current;
    if (!form) return;
    const set = (name: string, value: string) => {
      const input = form.elements.namedItem(name);
      if (input instanceof HTMLInputElement) input.value = value;
    };
    set("cpuCoreHour", "0.02");
    set("ramBlockHour", "0.000313");
    set("egressGb", "0.01");
    dirty?.();
    setErrors({});
    setStatus("Filled Bunny published USD defaults. Verify against Bunny’s pricing page before saving.");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const values = {
      cpuCoreHour: parseDollars(field(fields, "cpuCoreHour")),
      ramBlockHour: parseDollars(field(fields, "ramBlockHour")),
      egressGb: parseDollars(field(fields, "egressGb")),
    };
    const invalid = Object.fromEntries(Object.entries(values).filter(([, value]) => value === null)
      .map(([name]) => [name, "Enter a price in dollars, for example 0.02."]));
    setErrors(invalid);
    if (Object.keys(invalid).length) {
      setStatus("Enter each price in dollars, for example 0.02.");
      return;
    }
    const card = { ...values, ...(field(fields, "start") === "month" ? { effectiveFrom: periodStart } : {}) };
    const saved = await send("/v1/rate-card", editor.session, "PUT", card).catch(() => null);
    if (!editor.active()) return;
    if (saved?.ok) return editor.reload("Rate card added.", "rate-card");
    setStatus(saved?.status === 409 ? "A rate card already starts at that time."
      : saved ? await failure(saved) : "The manager didn't answer.");
  }

  return <form ref={formRef} className="settings-form" noValidate onInput={dirty} onSubmit={(event) => void save(event)}>
    <p className="form-help">Check <a href="https://bunny.net/docs/magic-containers/pricing" target="_blank" rel="noopener noreferrer">Bunny’s USD prices</a> before saving. Saved cards cannot be edited.{" "}
      <Button type="button" onClick={prefillDefaults}>Prefill Bunny USD defaults</Button></p>
    <div className="form-grid">
      <MoneyField label="CPU, per core-hour" name="cpuCoreHour" placeholder="0.02" error={errors.cpuCoreHour}
        hint="One CPU core in use for one hour." />
      <MoneyField label="Memory, per 64 MB block-hour" name="ramBlockHour" placeholder="0.000313" error={errors.ramBlockHour}
        hint="Divide the GB-hour price by 16. At $0.005, round up to $0.000313 per block." />
      <MoneyField label="Egress, per GB" name="egressGb" placeholder="0.01" error={errors.egressGb}
        hint="One rate applies to all regions. For a conservative budget, use the highest rate in your fleet." />
    </div>
    <fieldset className="choice">
      <legend>The prices apply from</legend>
      <label><input type="radio" name="start" value="month" defaultChecked={!hasExistingCards} />
        <span>The start of {monthName.format(periodStart)} (UTC) <small>Reprices usage from the month start until the next rate card.</small></span></label>
      <label><input type="radio" name="start" value="hour" defaultChecked={hasExistingCards} />
        <span>The current hour <small>Usage measured earlier keeps its price.</small></span></label>
    </fieldset>
    <SaveFooter label="Add rate card" status={status} inDialog={inDialog} />
  </form>;
}

/** Shown once above non-Rates tabs when no active rate card exists. */
function RateCardPrompt({ next, canEdit, onOpenRates }: {
  next?: RateCardView; canEdit: boolean; onOpenRates: () => void;
}) {
  return <div className="notice usage-unpriced-banner" data-tone="warning">
    <p>
      <strong>Usage isn’t priced yet.</strong>{" "}
      {next
        ? `New prices start ${dateTime.format(next.effectiveFrom)}.`
        : canEdit
          ? "Add a rate card to estimate costs and track budgets."
          : "An installation Admin can add a rate card to estimate costs."}
    </p>
    <a
      className="usage-unpriced-link"
      href={dashboardHref({ section: "usage", tab: "rates" })}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        onOpenRates();
        if (typeof document !== "undefined") document.getElementById("usage-tab-rates")?.focus();
      }}
    >
      {canEdit ? "Set up rates →" : "View rates →"}
    </a>
  </div>;
}

function RateCardSection({ latest, next, periodStart, hasExistingCards, canEdit, add, editor, dirty, notice }: {
  latest?: RateCardView; next?: RateCardView; periodStart: number; hasExistingCards: boolean;
  canEdit: boolean; add: () => void; editor: Editor; dirty: () => void; notice?: string;
}) {
  const heading = useId();
  return <section className="panel-section" aria-labelledby={heading}>
    <div className="panel-section-heading">
      <h3 id={heading}>Rate card</h3>
      {latest && canEdit && <Button onClick={add}>Add new prices</Button>}
    </div>
    {notice && <SavedNotice text={notice} />}
    {latest && <>
      <p className="form-help">The rate card in effect since {dateTime.format(latest.effectiveFrom)}. Usage measured from then on is priced with it.</p>
      <Prices card={latest} />
    </>}
    {next && <>
      <p className="form-help">New prices from {dateTime.format(next.effectiveFrom)}:</p>
      <Prices card={next} />
    </>}
    {!latest && (canEdit
      ? <>
        <p className="form-help">Add a rate card to price runner usage, forecast spend, and enforce budgets.</p>
        <RateCardForm periodStart={periodStart} hasExistingCards={hasExistingCards} editor={editor} inDialog={false} dirty={dirty} />
      </>
      : <p className="muted">No active rate card yet. An installation Admin can add one to estimate costs and track budgets.</p>)}
  </section>;
}

function budgetName(budget: BudgetView) {
  return budget.scope.kind === "fleet" ? "Fleet (every pool)" : `Pool ${budget.scope.poolId}`;
}

function budgetState(budget: BudgetView): { label: string; tone?: string } {
  if (budget.hold) return { label: budget.hold.mode === "shutdown" ? "Shutdown hold" : "Hold", tone: "critical" };
  if (budget.policy.limitMicrodollars === null) return { label: "No budget", tone: "inactive" };
  if (budget.exhausted) return { label: "Exhausted", tone: "critical" };
  if (budget.warning) return { label: "Past warning", tone: "attention" };
  if (budget.usageStatus !== "fresh") {
    return budget.policy.mode === "warn" ? { label: "Usage unknown", tone: "attention" } : { label: "New runners wait", tone: "attention" };
  }
  return { label: "Within budget", tone: "good" };
}

const modeLabels: Record<BudgetView["policy"]["mode"], string> = {
  warn: "Warn only", block: "Block new runners", shutdown: "Drain and shut down",
};

function BudgetDialog({ budget, currentPeriodStart, editor, dirty, close }: {
  budget: BudgetView; currentPeriodStart?: number; editor: Editor; dirty?: () => void; close: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [holdStatus, setHoldStatus] = useState("");
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const modeId = useId();
  const poolId = budget.scope.kind === "pool" ? budget.scope.poolId : null;
  const fleet = poolId === null;
  const path = fleet ? "/v1/budgets/fleet" : `/v1/budgets/pools/${encodeURIComponent(poolId)}`;
  const capabilities = fleet ? editor.session.capabilities.installation : editor.session.capabilities.pool;

  async function releaseHold() {
    if (!confirmed) {
      setHoldStatus("Tick the box to confirm you have checked the spend and the schedule.");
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
    if (sent?.ok) return editor.reload("Hold released. The next pass resumes the schedule.", "budgets");
    const error = sent ? (await sent.clone().json().catch(() => ({})) as { error?: string }).error : undefined;
    if (!editor.active()) return;
    if (error === "conflict") return editor.reload(reasons.conflict, "budgets", "Someone else changed this budget. The page couldn't refresh to show it, so use Refresh before trying again.");
    setHoldStatus((error && reasons[error]) ?? (sent ? await failure(sent) : "The manager didn't answer."));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const optional = (name: string) => field(fields, name).trim() === "" ? null : parseDollars(field(fields, name));
    const values = {
      limitMicrodollars: optional("limit"), reserveMicrodollars: parseDollars(field(fields, "reserve") || "0"),
      warningMicrodollars: optional("warning"), runnerAllowanceMicrodollars: fleet ? parseDollars(field(fields, "allowance") || "0") : 0,
    };
    const invalid: Errors = {};
    for (const name of ["limit", "warning"]) {
      if (field(fields, name).trim() !== "" && optional(name) === null) invalid[name] = dollarHint;
    }
    if (values.reserveMicrodollars === null) invalid.reserve = dollarHint;
    if (values.runnerAllowanceMicrodollars === null) invalid.allowance = dollarHint;
    setErrors(invalid);
    if (Object.keys(invalid).length) {
      setStatus("Enter amounts in dollars, for example 250 or 0.05.");
      return;
    }
    const saved = await send(path, editor.session, "PUT", {
      revision: budget.policy.revision, mode: field(fields, "mode"), ...values,
    }).catch(() => null);
    if (!editor.active()) return;
    if (saved?.ok) return editor.reload("Budget saved. The control loop evaluates it now.", "budgets");
    if (saved?.status === 409) return editor.reload("Someone else changed this budget; it has been reloaded.", "budgets",
      "Someone else changed this budget. The page couldn't refresh to show it, so use Refresh before trying again.");
    setStatus(saved ? await failure(saved) : "The manager didn't answer.");
  }

  return <UsageDialog title={`Budget · ${budgetName(budget)}`} close={close}>
    <p className="form-help">{describeBudgetStanding(budget, currentPeriodStart)}</p>
    {budget.hold && capabilities.includes("release-hold") && <section className="dialog-section">
      <h3>Release the hold</h3>
      <label className="field-check">
        <input type="checkbox" checked={confirmed} onChange={(event) => { dirty?.(); setConfirmed(event.target.checked); }} />
        I checked the spend and the runners that will start
      </label>
      <div className="form-footer">
        <Button variant="default" onClick={() => void releaseHold()}>Release hold</Button>
        <p className="notice" role="status" data-tone="error">{holdStatus}</p>
      </div>
    </section>}
    {capabilities.includes("edit-budget-policy") && <form className="settings-form" noValidate onInput={dirty} onSubmit={(event) => void save(event)}>
      <div className="form-grid">
        <div className="field">
          <label htmlFor={modeId}>When the budget runs out</label>
          <select id={modeId} name="mode" defaultValue={budget.policy.mode}>
            {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <MoneyField label="Monthly limit (USD)" name="limit" defaultValue={dollars(budget.policy.limitMicrodollars)}
          placeholder="No limit" hint="Leave blank for no limit." error={errors.limit} />
        <MoneyField label="Warn at (USD)" name="warning" defaultValue={dollars(budget.policy.warningMicrodollars)}
          placeholder="At the limit" hint="Leave blank to warn at the limit." error={errors.warning} />
        <MoneyField label="Safety reserve (USD)" name="reserve" defaultValue={dollars(budget.policy.reserveMicrodollars)}
          hint="Counted as spent, so the budget runs out this much early." error={errors.reserve} />
        {fleet && <MoneyField label="Reserve per new runner (USD)" name="allowance"
          defaultValue={dollars(budget.policy.runnerAllowanceMicrodollars)}
          hint="Held for each new runner until usage measures it." error={errors.allowance} />}
      </div>
      <SaveFooter label="Save budget" status={status} />
    </form>}
  </UsageDialog>;
}

function BudgetRow({ budget, currentPeriodStart, editor, edit }: {
  budget: BudgetView; currentPeriodStart?: number; editor: Editor; edit: () => void;
}) {
  const fleet = budget.scope.kind === "fleet";
  const capabilities = fleet ? editor.session.capabilities.installation : editor.session.capabilities.pool;
  const canEdit = capabilities.includes("edit-budget-policy");
  const canRelease = budget.hold !== null && capabilities.includes("release-hold");
  const { limitMicrodollars, warningMicrodollars, reserveMicrodollars, runnerAllowanceMicrodollars } = budget.policy;
  const state = budgetState(budget);
  const action = canEdit ? "Edit" : "Release hold";
  return <tr>
    <th scope="row">{budgetName(budget)}</th>
    <td>
      <Badge label={state.label} tone={state.tone} />
      <small>{describeBudgetStanding(budget, currentPeriodStart)}</small>
      {budget.usageStatus === "fresh" && budget.usage && limitMicrodollars !== null && limitMicrodollars > 0 &&
        <meter min={0} max={limitMicrodollars} value={Math.min(budget.usage.spendMicrodollars, limitMicrodollars)}
          aria-label={`Budget used · ${number.format(budget.usage.spendMicrodollars / limitMicrodollars * 100)}%`} />}
    </td>
    <td>{limitMicrodollars === null ? "—" : modeLabels[budget.policy.mode]}</td>
    <td className="numeric">{limitMicrodollars === null ? "—" : warningMicrodollars === null ? "At the limit" : formatMicrodollars(warningMicrodollars)}</td>
    <td className="numeric">{formatMicrodollars(reserveMicrodollars)}
      {fleet && runnerAllowanceMicrodollars > 0 && <small>+ {formatMicrodollars(runnerAllowanceMicrodollars)} per new runner</small>}</td>
    <td>{(canEdit || canRelease) && <div className="row-actions">
      <Button aria-label={`${action} budget for ${budgetName(budget)}`} onClick={edit}>{action}</Button>
    </div>}</td>
  </tr>;
}

function Budgets({ budgets, currentPeriodStart, pool, editor, dirty, notice }: {
  budgets: BudgetView[] | null; currentPeriodStart?: number; pool: string; editor: Editor; dirty?: () => void; notice?: string;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const heading = useId();
  const key = (budget: BudgetView) => budget.scope.kind === "fleet" ? "fleet" : `pool:${budget.scope.poolId}`;
  const visible = budgets?.filter(({ scope }) => scope.kind === "fleet" || !pool || scope.poolId === pool);
  const open = visible?.find((budget) => key(budget) === editing);
  return <section className="panel-section" aria-labelledby={heading}>
    <div className="panel-section-heading">
      <h3 id={heading}>Budgets</h3>
      <p className="muted">Monthly spend limits, judged on the priced estimate.</p>
    </div>
    {notice && <SavedNotice text={notice} />}
    {visible ? visible.length ? <div className="table-wrap" tabIndex={0} role="region" aria-label="Budgets">
      <table className="data-table">
        <thead><tr>
          {["Scope", "Standing", "When it runs out", "Warn at", "Safety reserve", ""].map((label, index) =>
            <th key={index} scope="col" className={index === 3 || index === 4 ? "numeric" : undefined}>{label}</th>)}
        </tr></thead>
        <tbody>{visible.map((budget) => <BudgetRow key={key(budget)} budget={budget} currentPeriodStart={currentPeriodStart} editor={editor}
          edit={() => setEditing(key(budget))} />)}</tbody>
      </table>
    </div>
      : <p className="muted">No budgets available.</p>
      : <p className="muted">Budgets are unavailable right now.</p>}
    {open && <BudgetDialog budget={open} currentPeriodStart={currentPeriodStart} editor={editor} dirty={dirty} close={() => {
      setEditing(null);
      editor.discard();
    }} />}
  </section>;
}

function UsageRow({ name, totals, priced }: { name: string; totals: UsageTotals; priced: boolean }) {
  const cost = (metric: keyof UsageTotals["cost"]) => {
    const minutes = totals.pricedMinutes[metric === "total" ? "any" : metric];
    return minutes ? formatMicrodollars(totals.cost[metric]) : "—";
  };
  const amounts = [totals.runnerHours, totals.coreHours, totals.ramGbHours, totals.egressGb].map((value, index) =>
    <td key={index} className="numeric">{number.format(value)}</td>);
  return <tr>
    <th scope="row">{name}</th>
    {amounts}
    {priced && (totals.pricedMinutes.any
      ? (["cpu", "ram", "egress", "total"] as const).map((metric) => <td key={metric} className="numeric">{cost(metric)}</td>)
      : <td colSpan={4} className="table-note">{totals.unpricedPodMinutes ? "Not priced" : "Not measured yet"}</td>)}
  </tr>;
}

export function UsageTable({ estimate, hideUnpricedNote = false }: {
  estimate: UsageResponse["estimate"]; hideUnpricedNote?: boolean;
}) {
  const { totals } = estimate;
  const priced = totals.pricedMinutes.any > 0;
  const columns = ["Scope", "Runner-hours", "Core-hours", "Memory GB-hours", "Egress GB", ...priced ? ["CPU", "Memory", "Egress", "Total"] : []];
  return <>
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Usage by pool">
      <table className="data-table">
        <thead><tr>{columns.map((label, index) =>
          <th key={label} scope="col" className={index ? "numeric" : undefined}>{label}</th>)}</tr></thead>
        <tbody>
          {estimate.pools.map((entry) => <UsageRow key={entry.poolId} name={entry.poolId} totals={entry} priced={priced} />)}
        </tbody>
        {estimate.pools.length !== 1 && <tfoot><UsageRow name="All shown pools" totals={totals} priced={priced} /></tfoot>}
      </table>
    </div>
    {!priced
      ? (!totals.unpricedPodMinutes
        ? <p className="usage-footnote">Costs aren’t shown: these runners have no measurements to price yet.</p>
        : !hideUnpricedNote && <p className="usage-footnote">Costs aren’t shown: no rate card covers this usage.</p>)
      : totals.unpricedPodMinutes > 0 && <p className="usage-footnote">
        {runnerHours(totals.unpricedPodMinutes)} had no rate card and {totals.unpricedPodMinutes === 60 ? "is" : "are"} not priced.</p>}
  </>;
}

function forecastTile(estimate: UsageResponse["estimate"]): [ReactNode, ReactNode] {
  if (estimate.forecast) {
    const days = estimate.forecast.lookbackDays;
    return [formatMicrodollars(estimate.forecast.monthEndMicrodollars), `By month end, if the last ${days} complete day${days === 1 ? "" : "s"} continue`];
  }
  return ["No forecast", estimate.forecastUnavailable === "too-early" ? "Needs a full measured day this month"
    : estimate.forecastUnavailable === "unpriced" ? "Some recent usage has no rate card" : "Recent days have too many measurement gaps"];
}

function UsageSummary({ data, hasRateCard }: { data: UsageResponse; hasRateCard: boolean }) {
  const { estimate, provider } = data;
  const { totals } = estimate;
  const coverage = coveragePercent(totals);
  const priced = totals.pricedMinutes.any > 0;
  if (coverage === null && provider.monthlyCost === null) {
    return <p className="muted">No runner measurements for this month.</p>;
  }
  const tiles: Array<{ term: string; value: [ReactNode, ReactNode]; empty: boolean }> = [];
  if (priced) {
    tiles.push({
      term: data.period.current ? "Estimated month to date" : "Estimated month total",
      empty: false,
      value: [formatMicrodollars(totals.cost.total), `${runnerHours(totals.pricedMinutes.any)} priced${totals.unpricedPodMinutes
        ? ` · ${runnerHours(totals.unpricedPodMinutes)} not priced` : ""}`],
    });
    if (data.period.current) {
      tiles.push({ term: "Forecast", value: forecastTile(estimate), empty: !estimate.forecast });
    }
  }
  if (coverage !== null) {
    tiles.push({
      term: "Measured",
      empty: false,
      value: [`${coverage}%`, `of runner minutes${estimate.complete ? "" : " · gaps are not priced"}`],
    });
    if (!priced) {
      tiles.push({
        term: "Runner-hours",
        empty: false,
        value: [number.format(totals.runnerHours), `${number.format(totals.coreHours)} core-h · ${number.format(totals.ramGbHours)} GB-h RAM`],
      });
    }
  }
  if (provider.monthlyCost !== null) {
    tiles.push({
      term: "Bunny monthly cost",
      empty: false,
      value: [amount.format(provider.monthlyCost), `Bunny’s own figure, across ${provider.apps} app${provider.apps === 1 ? "" : "s"}`],
    });
  }
  return <>
    <dl className="stat-tiles">{tiles.map(({ term, value: [value, detail], empty }) => <div key={term}>
      <dt>{term}</dt>
      <dd className={empty ? "stat-empty" : undefined}>{value}<small>{detail}</small></dd>
    </div>)}</dl>
    <p className="usage-footnote">
      {estimate.measured ? `Usage through ${dateTime.format(estimate.through)}` : "Nothing measured yet"}
      {" · "}{estimate.source === "validated-estimate" ? "Checked against Bunny's charges in the pilot" : "Not yet checked against Bunny's charges"}
      {!priced && hasRateCard && totals.unpricedPodMinutes > 0
        ? ` · ${runnerHours(totals.unpricedPodMinutes)} measured before the active rate card` : ""}
    </p>
  </>;
}

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function downloadText(filename: string, content: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Spend anomaly alert when the newest complete UTC day spikes >= 2x baseline and >= $0.50. */
export function SpendAnomalyBanner({ anomaly }: { anomaly: SpendAnomaly | null }) {
  if (!anomaly) return null;
  return <div className="notice" data-tone="warning" role="alert">
    <strong>Spend anomaly detected on {utcDate(anomaly.dayStart)} UTC:</strong>{" "}
    {formatMicrodollars(anomaly.spendMicrodollars)} ({anomaly.multiplier.toFixed(1)}x vs trailing {anomaly.baselineDays}-day average of{" "}
    {formatMicrodollars(anomaly.baselineAverageMicrodollars)}, +{formatMicrodollars(anomaly.deltaMicrodollars)}).
  </div>;
}

/** Daily burn rate and budget runway strip for the current UTC month. */
export function BudgetRunwayStrip({
  data,
  budget,
}: {
  data: UsageResponse;
  budget: BudgetView | null;
}) {
  if (!data.period.current) return null;
  const burn = dailyBurnRate(data.estimate);
  const limit = budget?.policy.limitMicrodollars ?? null;
  if (burn === null && limit === null) return null;

  const runway = computeBudgetRunway({
    limitMicrodollars: limit,
    spendMicrodollars: data.estimate.totals.cost.total,
    dailyAverageMicrodollars: burn,
    projectedMonthEndMicrodollars: data.estimate.forecast?.monthEndMicrodollars ?? null,
    nowMs: data.estimate.through,
    periodEndMs: data.period.end,
  });

  const daysLeftText = runway.status === "exceeded"
    ? "Budget exceeded"
    : runway.daysUntilExhaustion === null
      ? (limit === null ? "No limit set" : burn === 0 ? "No daily burn" : "Needs 1 complete day")
      : `${number.format(runway.daysUntilExhaustion)} day${runway.daysUntilExhaustion === 1 ? "" : "s"}`;

  const runwayDetail = runway.status === "exceeded"
    ? `Over limit by ${formatMicrodollars(Math.max(0, data.estimate.totals.cost.total - (limit ?? 0)))}`
    : runway.status === "projected-overrun"
      ? `Projected +${formatMicrodollars(runway.projectedOverrunMicrodollars)} overrun before month end`
      : runway.status === "on-track"
        ? `On track · ${number.format(runway.daysRemainingInPeriod)} days left in UTC month`
        : `${number.format(runway.daysRemainingInPeriod)} days left in UTC month`;

  const projectionText = runway.projectedMonthEndMicrodollars !== null
    ? (limit !== null
      ? `${formatMicrodollars(runway.projectedMonthEndMicrodollars)} / ${formatMicrodollars(limit)}`
      : formatMicrodollars(runway.projectedMonthEndMicrodollars))
    : "—";

  return <section className="panel-section" aria-label="Burn rate and budget runway">
    <div className="panel-section-heading">
      <h3>Burn rate &amp; budget runway</h3>
      {runway.status === "projected-overrun" && <Badge label="Projected overrun" tone="attention" />}
      {runway.status === "exceeded" && <Badge label="Exceeded" tone="critical" />}
      {runway.status === "on-track" && <Badge label="On track" tone="good" />}
    </div>
    {(runway.status === "projected-overrun" || runway.status === "exceeded") && (
      <div className="notice" data-tone={runway.status === "exceeded" ? "error" : "warning"} role="status">
        {runway.status === "exceeded"
          ? `Month-to-date spend (${formatMicrodollars(data.estimate.totals.cost.total)}) has reached the ${formatMicrodollars(limit!)} monthly budget.`
          : `${runway.dailyBurnRateMicrodollars !== null ? `At ${formatMicrodollars(runway.dailyBurnRateMicrodollars)}/day, spend` : "Spend"} is projected to reach ${formatMicrodollars(runway.projectedMonthEndMicrodollars!)} (+${formatMicrodollars(runway.projectedOverrunMicrodollars)} over the ${formatMicrodollars(limit!)} limit) by month end${runway.daysUntilExhaustion !== null ? `, exhausting the budget in ${number.format(runway.daysUntilExhaustion)} day${runway.daysUntilExhaustion === 1 ? "" : "s"}` : ""}.`}
      </div>
    )}
    <dl className="stat-tiles">
      <div>
        <dt>Daily burn rate</dt>
        <dd className={runway.dailyBurnRateMicrodollars === null ? "stat-empty" : undefined}>
          {runway.dailyBurnRateMicrodollars === null ? "No burn rate yet" : `${formatMicrodollars(runway.dailyBurnRateMicrodollars)}/day`}
          <small>{data.estimate.forecast ? `Last ${data.estimate.forecast.lookbackDays} complete UTC day${data.estimate.forecast.lookbackDays === 1 ? "" : "s"}` : "From trailing complete UTC days"}</small>
        </dd>
      </div>
      <div>
        <dt>Projected vs budget</dt>
        <dd className={runway.projectedMonthEndMicrodollars === null ? "stat-empty" : undefined}>
          {projectionText}
          <small>{limit !== null ? (budget?.scope.kind === "pool" ? `Pool ${budget.scope.poolId} monthly limit` : "Fleet monthly limit") : <>Set a monthly limit in <a href={dashboardHref({ section: "usage", tab: "budgets" })}>Budgets</a></>}</small>
        </dd>
      </div>
      <div>
        <dt>Budget runway</dt>
        <dd className={runway.status === "insufficient-data" ? "stat-empty" : undefined}>
          {daysLeftText}
          <small>{runwayDetail}</small>
        </dd>
      </div>
    </dl>
  </section>;
}

/** Lightweight SVG bar visualization of daily estimated spend with anomaly highlighting. */
export function DailySpendChart({
  days,
  anomaly,
}: {
  days: ReadonlyArray<{ dayStart: number } & UsageTotals>;
  anomaly: SpendAnomaly | null;
}) {
  if (!days.length) return null;
  const maxCost = Math.max(...days.map((d) => d.cost.total), 1);
  const width = 640;
  const height = 148;
  const padTop = 14;
  const padBottom = 22;
  const plotHeight = height - padTop - padBottom;
  const slotWidth = width / days.length;
  const barWidth = Math.max(4, Math.min(28, slotWidth * 0.72));
  const firstLabel = utcDate(days[0]!.dayStart).slice(5);
  const lastLabel = utcDate(days[days.length - 1]!.dayStart).slice(5);
  return <section className="panel-section" aria-label="Daily spend trend">
    <div className="panel-section-heading">
      <h3>Daily spend trend (UTC)</h3>
      <p className="muted">Peak day {formatMicrodollars(maxCost)} · hover bars for CPU / Memory / Egress breakdown</p>
    </div>
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-36 block" role="img"
        aria-label={`Daily estimated spend across ${days.length} UTC day${days.length === 1 ? "" : "s"}, peaking at ${formatMicrodollars(maxCost)}`}>
        <line x1={0} y1={padTop + plotHeight} x2={width} y2={padTop + plotHeight} stroke="var(--border)" strokeWidth={1} />
        {days.map((entry, index) => {
          const ratio = entry.cost.total / maxCost;
          const barHeight = entry.cost.total > 0 ? Math.max(3, ratio * plotHeight) : 1;
          const x = index * slotWidth + (slotWidth - barWidth) / 2;
          const y = padTop + plotHeight - barHeight;
          const isAnomaly = anomaly !== null && entry.dayStart === anomaly.dayStart;
          const date = utcDate(entry.dayStart);
          const tooltip = `${date} UTC · Total ${formatMicrodollars(entry.cost.total)} (CPU ${formatMicrodollars(entry.cost.cpu)}, Memory ${formatMicrodollars(entry.cost.ram)}, Egress ${formatMicrodollars(entry.cost.egress)})${isAnomaly ? ` · Anomaly (${anomaly.multiplier.toFixed(1)}x baseline)` : ""}`;
          return <g key={entry.dayStart}>
            <rect
              x={x}
              y={y}
              width={barWidth}
              height={barHeight}
              rx={2}
              fill={isAnomaly ? "var(--warn)" : "var(--accent)"}
              opacity={entry.cost.total > 0 ? 0.92 : 0.25}
              data-anomaly={isAnomaly ? "true" : undefined}
            >
              <title>{tooltip}</title>
            </rect>
          </g>;
        })}
        <text x={2} y={height - 4} fontSize={10} fill="var(--muted)">{firstLabel}</text>
        {days.length > 1 && <text x={width - 2} y={height - 4} fontSize={10} textAnchor="end" fill="var(--muted)">{lastLabel}</text>}
      </svg>
    </div>
  </section>;
}

/** Regional cost and egress breakdown with Bunny published regional egress reference rates. */
export function RegionalUsageTable({
  regions,
  priced,
}: {
  regions: ReadonlyArray<{ region: string } & UsageTotals>;
  priced: boolean;
}) {
  if (!regions.length) return null;
  const sorted = [...regions].sort((a, b) => b.cost.total - a.cost.total || a.region.localeCompare(b.region));
  return <section className="panel-section" aria-label="Usage by region">
    <div className="panel-section-heading">
      <h3>Regional cost &amp; egress breakdown</h3>
      <p className="muted">Saved rates apply uniformly; <a href={regionalEgress.source} target="_blank" rel="noopener noreferrer">Bunny regional egress rates</a> shown for comparison.</p>
    </div>
    <div className="table-wrap" tabIndex={0} role="region" aria-label="Regional breakdown">
      <table className="data-table">
        <thead><tr>
          <th scope="col">Region</th>
          <th scope="col" className="numeric">CPU</th>
          <th scope="col" className="numeric">Memory</th>
          <th scope="col" className="numeric">Egress GB</th>
          {priced && <th scope="col" className="numeric">Estimated cost</th>}
          <th scope="col">Bunny regional egress rate</th>
        </tr></thead>
        <tbody>
          {sorted.map((entry) => {
            const tier = regionalEgressForCode(entry.region);
            return <tr key={entry.region}>
              <th scope="row">{entry.region}</th>
              <td className="numeric">{priced && entry.pricedMinutes.cpu ? formatMicrodollars(entry.cost.cpu) : `${number.format(entry.coreHours)} core-h`}</td>
              <td className="numeric">{priced && entry.pricedMinutes.ram ? formatMicrodollars(entry.cost.ram) : `${number.format(entry.ramGbHours)} GB-h`}</td>
              <td className="numeric">{number.format(entry.egressGb)}</td>
              {priced && <td className="numeric">{entry.pricedMinutes.any ? formatMicrodollars(entry.cost.total) : "—"}</td>}
              <td>{tier ? `${formatMicrodollars(tier.microdollarsPerGb)}/GB · ${tier.zone}` : "—"}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </section>;
}

export function UsageTabs({ activeTab, onSelectTab }: {
  activeTab: UsageTab;
  onSelectTab: (tab: UsageTab) => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLAnchorElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % usageTabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + usageTabs.length) % usageTabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = usageTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = usageTabs[nextIndex]!.id;
    onSelectTab(next);
    if (typeof document !== "undefined") document.getElementById(`usage-tab-${next}`)?.focus();
  }

  return <div className="usage-tabs" role="tablist" aria-label="Usage sections">
    {usageTabs.map(({ id, label }, index) => {
      const selected = activeTab === id;
      return <a
        key={id}
        id={`usage-tab-${id}`}
        role="tab"
        className="usage-tab"
        href={dashboardHref({ section: "usage", tab: id })}
        aria-selected={selected}
        aria-controls={`usage-panel-${id}`}
        tabIndex={selected ? 0 : -1}
        onKeyDown={(event) => onKeyDown(event, index)}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          onSelectTab(id);
        }}
      >
        {label}
      </a>;
    })}
  </div>;
}

function CostOverTimeDisclosure({ pools, billing }: {
  pools: readonly { id: string; name: string }[];
  billing: { from: number; to: number; pool: string; live: boolean };
}) {
  const [open, setOpen] = useState(false);
  return <details className="panel-section" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>Cost over time</summary>
    {open && <AnalyticsDashboard pools={pools} active canSeeCost billing={billing} />}
  </details>;
}

export function UsageDetails({ data, budgets, currentPeriodStart, pool, tab, onSelectTab, editor, dirty, inlineDirty, notice, costOverTime }: {
  data: UsageResponse;
  budgets: BudgetView[] | null;
  currentPeriodStart?: number;
  pool: string;
  tab: UsageTab;
  onSelectTab: (tab: UsageTab) => void;
  editor: Editor;
  dirty: () => void;
  inlineDirty?: () => void;
  notice: Notice | null;
  costOverTime?: { pools: readonly { id: string; name: string }[]; billing: { from: number; to: number; pool: string; live: boolean } };
}) {
  const [addingRates, setAddingRates] = useState(false);
  const now = Date.now();
  const latest = activeRateCard(data.rateCards, now);
  const next = data.rateCards.find(({ effectiveFrom }) => effectiveFrom > now);
  const canEditRates = editor.session.capabilities.installation.includes("edit-budget-policy");
  const add = () => setAddingRates(true);
  const priced = data.estimate.totals.pricedMinutes.any > 0;
  const days = data.estimate.days ?? [];
  const regions = data.estimate.regions ?? [];
  const anomaly = priced ? detectSpendAnomaly(days, data.estimate.through) : null;
  const activeBudget = budgets?.find((b) =>
    pool ? (b.scope.kind === "pool" && b.scope.poolId === pool) : b.scope.kind === "fleet") ?? null;

  return <div className="usage-details">
    {!latest && tab !== "rates" && <RateCardPrompt next={next} canEdit={canEditRates} onOpenRates={() => onSelectTab("rates")} />}
    <div role="tabpanel" id="usage-panel-overview" aria-labelledby="usage-tab-overview" className="usage-tab-panel" hidden={tab !== "overview"}>
      <SpendAnomalyBanner anomaly={anomaly} />
      <UsageSummary data={data} hasRateCard={Boolean(latest)} />
      {priced && <BudgetRunwayStrip data={data} budget={activeBudget} />}
      {priced && days.length > 0 && <DailySpendChart days={days} anomaly={anomaly} />}
      {priced && costOverTime && <CostOverTimeDisclosure pools={costOverTime.pools} billing={costOverTime.billing} />}
      <details className="panel-section"><summary>How this is estimated</summary><p className="muted">{data.provider.note}</p>
        <ul>{data.assumptions.map((text) => <li key={text}>{text}</li>)}</ul>
      </details>
    </div>
    <div role="tabpanel" id="usage-panel-by-pool" aria-labelledby="usage-tab-by-pool" className="usage-tab-panel" hidden={tab !== "by-pool"}>
      {data.estimate.totals.expectedPodMinutes > 0
        ? <UsageTable estimate={data.estimate} hideUnpricedNote={!latest} />
        : <p className="muted">{pool ? `No runner usage recorded for pool ${pool} in this month.` : "No runner usage recorded for this month."}</p>}
    </div>
    <div role="tabpanel" id="usage-panel-by-region" aria-labelledby="usage-tab-by-region" className="usage-tab-panel" hidden={tab !== "by-region"}>
      {regions.length > 0
        ? <RegionalUsageTable regions={regions} priced={priced} />
        : <section className="panel-section" aria-label="Usage by region">
          <div className="panel-section-heading">
            <h3>Regional cost &amp; egress breakdown</h3>
            <p className="muted"><a href={regionalEgress.source} target="_blank" rel="noopener noreferrer">Bunny regional egress rates</a> shown for comparison.</p>
          </div>
          <p className="muted">{pool ? `No regional usage recorded for pool ${pool} in this month.` : "No regional usage recorded for this month."}</p>
        </section>}
    </div>
    <div role="tabpanel" id="usage-panel-budgets" aria-labelledby="usage-tab-budgets" className="usage-tab-panel" hidden={tab !== "budgets"}>
      <Budgets budgets={budgets} currentPeriodStart={currentPeriodStart} pool={pool} editor={editor} dirty={dirty}
        notice={notice?.section === "budgets" ? notice.text : undefined} />
    </div>
    <div role="tabpanel" id="usage-panel-rates" aria-labelledby="usage-tab-rates" className="usage-tab-panel" hidden={tab !== "rates"}>
      <RateCardSection latest={latest} next={next} periodStart={data.period.start}
        hasExistingCards={data.rateCards.length > 0} canEdit={canEditRates} add={add} editor={editor} dirty={inlineDirty ?? dirty}
        notice={notice?.section === "rate-card" ? notice.text : undefined} />
    </div>
    {addingRates && <UsageDialog title="Add rate card" close={() => {
      setAddingRates(false);
      editor.discard();
    }}>
      <RateCardForm periodStart={data.period.start} hasExistingCards={data.rateCards.length > 0} editor={editor} dirty={dirty} />
    </UsageDialog>}
  </div>;
}

type UsageRoot = { render(node: ReactNode): void; unmount(): void };
export interface CreateUsageOptions {
  createContainerRoot?: (container: HTMLElement) => UsageRoot;
}

/** Usage refreshes in the background only while nobody is editing the current response. */
export function createUsage(container: HTMLElement, options?: CreateUsageOptions) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let session: EditorSession | null = null;
  let pools: readonly { id: string; name: string }[] = [];
  let months: string[] = [];
  let month = "";
  let pool = "";
  let tab: UsageTab = "overview";
  let status = "";
  let notice: Notice | null = null;
  let report: { data: UsageResponse; budgets: BudgetView[] | null; currentPeriodStart?: number; pool: string } | null = null;
  let request = 0;
  let accessGeneration = 0;
  let renderKey = 0;
  let foreground = 0;
  let inlineDirty = false;
  let dialogDirty = false;
  let active = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const editing = () => inlineDirty || dialogDirty || container.querySelector(".settings-form:focus-within, dialog[open]") !== null;

  function setTab(next: UsageTab) {
    if (tab === next) return;
    tab = next;
    for (const dialog of container.querySelectorAll<HTMLDialogElement>("dialog[open]")) dialog.close();
    render();
  }

  function selectTab(next: UsageTab) {
    const href = dashboardHref({ section: "usage", tab: next });
    if (typeof window !== "undefined" && window.location.hash !== href) {
      window.location.hash = href;
    }
    setTab(next);
  }

  function exportReport(format: "csv" | "json") {
    if (!report) return;
    const monthSlug = new Date(report.data.period.start).toISOString().slice(0, 7);
    const scopeSlug = report.pool ? `-${report.pool}` : "";
    if (format === "csv") {
      downloadText(`usage-${monthSlug}${scopeSlug}.csv`, buildUsageCsv(report.data), "text/csv;charset=utf-8");
    } else {
      downloadText(`usage-${monthSlug}${scopeSlug}.json`, buildUsageJson(report.data), "application/json;charset=utf-8");
    }
  }

  function render() {
    if (!session) return;
    const lifetime = accessGeneration;
    const currentEditor = () => active && accessGeneration === lifetime;
    const editor: Editor = {
      session, active: currentEditor,
      reload: (message, section, unread) => { if (currentEditor()) void load(message, false, section, unread); },
      discard: () => { if (accessGeneration === lifetime) dialogDirty = false; },
    };
    const costOverTime = active && report && report.pool === pool && new Date(report.data.period.start).toISOString().slice(0, 7) === month
      ? {
        pools,
        billing: {
          from: report.data.period.start,
          to: Math.min(Math.floor(Date.now() / 300_000) * 300_000, report.data.period.end),
          pool: report.pool,
          live: report.data.period.current,
        },
      }
      : undefined;
    root.render(<>
      <div className="usage-header">
        <CardTitle>Runner costs</CardTitle>
        <p className="muted usage-status" role="status">{status}</p>
      </div>
      <div className="usage-toolbar">
        <div className="filters panel-filters">
          <label>Month (UTC)<select value={month} onChange={(event) => { month = event.target.value; void load(); }}>
            {months.map((value) => <option key={value}>{value}</option>)}
          </select></label>
          <label>Pool<select value={pool} onChange={(event) => { pool = event.target.value; void load(); }}>
            <option value="">All pools</option>
            {pools.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select></label>
        </div>
        <div className="export-actions">
          <Button type="button" disabled={!report} onClick={() => exportReport("csv")}>Export CSV</Button>
          <Button type="button" disabled={!report} onClick={() => exportReport("json")}>Export JSON</Button>
        </div>
      </div>
      <UsageTabs activeTab={tab} onSelectTab={selectTab} />
      {report && <UsageDetails key={renderKey} {...report} tab={tab} onSelectTab={selectTab} editor={editor}
        dirty={() => { dialogDirty = true; }} inlineDirty={() => { inlineDirty = true; }} notice={notice} costOverTime={costOverTime} />}
    </>);
  }

  /** A write's result when the page couldn't read back what it changed. */
  const unconfirmed = (message: string, unread?: string) =>
    unread ?? `${message} The page couldn't refresh, so the figures below may be out of date. Use Refresh to update them.`;

  async function load(message = "", background = false, section?: Section, unread?: string, force = false) {
    if (!active || !session || (background && foreground)) return;
    const current = ++request;
    const scope = pool;
    if (!background) {
      foreground = current;
      status = "Loading…";
      render();
    }
    const params = new URLSearchParams({ month });
    if (scope) params.set("pool", scope);
    const queryKey = ["manager-usage", month, scope] as const;
    try {
      if (section || force) {
        await queries.cancelQueries({ queryKey, exact: true });
        queries.removeQueries({ queryKey, exact: true });
      }
      const result = await queries.fetchQuery({
        queryKey,
        staleTime: background || section || force ? 0 : 30_000,
        queryFn: async ({ signal }) => {
          const [data, budgets] = await Promise.all([
            fetchJson<UsageResponse>(`/v1/usage?${params}`, signal),
            fetchJson<{ period?: { start: number; end: number }; budgets: BudgetView[] }>("/v1/budgets", signal).catch(() => null),
          ]);
          return {
            data,
            budgets: budgets?.budgets ?? null,
            currentPeriodStart: budgets?.period?.start ?? (data.period.current ? data.period.start : undefined),
            pool: scope,
          };
        },
      });
      if (current !== request || (background && editing())) return;
      report = result;
      if (!background) renderKey++;
      inlineDirty = false;
      dialogDirty = false;
      // Budgets are read separately and may fail alone; a budget write's result can only claim what was read back.
      const readBack = section !== "budgets" || result.budgets !== null;
      notice = section && message ? { section, text: readBack ? message : unconfirmed(message, unread) } : null;
      status = (!section && message) || (result.data.estimate.lastCollectedAt
        ? `Last collected ${dateTime.format(result.data.estimate.lastCollectedAt)}` : "");
      render();
    } catch {
      if (current !== request || (background && editing())) return;
      if (section && message) {
        // The write was answered: close its editor and keep its outcome beside the stale figures.
        notice = { section, text: unconfirmed(message, unread) };
        renderKey++;
        inlineDirty = false;
        dialogDirty = false;
      }
      status = "Usage is unavailable right now.";
      render();
    } finally {
      if (foreground === current) foreground = 0;
    }
  }

  function cancelReads(clearCache = false) {
    request++;
    foreground = 0;
    if (clearCache) queries.removeQueries({ queryKey: ["manager-usage"] });
    else void queries.cancelQueries({ queryKey: ["manager-usage"] });
  }

  function refresh() {
    if (active && !container.hidden && session && !editing()) void load("", true, undefined, undefined, true);
  }

  return {
    refresh,
    setTab,
    setActive(next: boolean) {
      if (active === next) return;
      active = next;
      clearInterval(timer);
      if (!active) {
        cancelReads(false);
        // A modal left open on a hidden page would keep the next page inert.
        for (const dialog of container.querySelectorAll<HTMLDialogElement>("dialog[open]")) dialog.close();
        inlineDirty = false;
        dialogDirty = false;
      } else {
        timer = setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
      }
      if (active && session && !foreground && !editing()) void load();
      else render();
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
      if (active) {
        void load();
        clearInterval(timer);
        timer = setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
      }
    },
    hide() {
      clearInterval(timer);
      cancelReads(true);
      accessGeneration++;
      inlineDirty = false;
      dialogDirty = false;
      session = null;
      report = null;
      status = "";
      notice = null;
      container.hidden = true;
      root.render(null);
    },
  };
}

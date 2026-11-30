import { el, failure, field, send, type EditorSession } from "./settings.ts";
import {
  coveragePercent, describeBudgetStanding, describeForecast, formatMicrodollars, parseDollars, recentMonths, type BudgetView,
} from "./usage-model.ts";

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

function option(value: string, text: string): HTMLOptionElement {
  const element = el("option", { value }, text);
  return element;
}

function row(cells: string[], header = false): HTMLTableRowElement {
  const tr = el("tr");
  cells.forEach((text, index) => tr.append(el(header ? "th" : index === 0 ? "th" : "td", header ? { scope: "col" } : index === 0 ? { scope: "row" } : {}, text)));
  return tr;
}

/** The Usage panel: one UTC month's estimated runner cost, its drivers, a forecast and Bunny's own figure. */
export function createUsage(container: HTMLElement) {
  const month = el("select");
  const pool = el("select");
  const status = el("p", { class: "muted", role: "status" });
  const body = el("div");
  const controls = el("div", { class: "filters" });
  controls.append(field("Month (UTC)", month), field("Pool", pool));
  container.replaceChildren(el("h2", {}, "Usage"), controls, status, body);
  let session: EditorSession | null = null;
  let request = 0;

  function rateCardForm(cards: UsageResponse["rateCards"], periodStart: number): HTMLElement {
    const monthName = new Date(periodStart).toISOString().slice(0, 7);
    const section = el("div", { class: "settings-form" });
    const now = Date.now();
    const latest = cards.filter(({ effectiveFrom }) => effectiveFrom <= now).at(-1);
    const next = cards.find(({ effectiveFrom }) => effectiveFrom > now);
    const describe = (card: UsageResponse["rateCards"][number]) =>
      `${formatMicrodollars(card.cpuCoreHour)} per core-hour, ${formatMicrodollars(card.ramBlockHour)} per 64 MB block-hour, ${formatMicrodollars(card.egressGb)} per GB egress`;
    section.append(el("h3", {}, "Rate card"), el("p", { class: "muted" }, latest
      ? `In effect since ${dateTime.format(latest.effectiveFrom)}: ${describe(latest)}.`
      : "No rate card in effect, so usage isn't priced. Enter Bunny's current prices."));
    if (next) section.append(el("p", { class: "muted" }, `From ${dateTime.format(next.effectiveFrom)}: ${describe(next)}.`));
    if (!session?.capabilities.installation.includes("edit-budget-policy")) return section;
    const inputs = {
      cpuCoreHour: el("input", { name: "cpuCoreHour", inputmode: "decimal", required: "", placeholder: "0.02" }),
      ramBlockHour: el("input", { name: "ramBlockHour", inputmode: "decimal", required: "", placeholder: "0.0005" }),
      egressGb: el("input", { name: "egressGb", inputmode: "decimal", required: "", placeholder: "0.01" }),
    };
    const fromMonthStart = el("input", { type: "checkbox", name: "fromMonthStart" });
    // Cards start on the hour: the current one unless the whole month is chosen.
    const result = el("p", { class: "muted", role: "status" });
    const form = el("form", { class: "settings-actions" });
    form.append(
      field("USD per core-hour", inputs.cpuCoreHour), field("USD per 64 MB block-hour", inputs.ramBlockHour),
      field("USD per GB egress", inputs.egressGb), field(`Price all of ${monthName}`, fromMonthStart, "Otherwise the card starts at the current hour."),
      el("button", { class: "button primary", type: "submit" }, "Add rate card"),
    );
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, parseDollars(input.value)]));
      const missing = Object.entries(values).find(([, value]) => value === null);
      if (missing) {
        result.textContent = "Enter each price in dollars, for example 0.02.";
        return;
      }
      // The whole month is the one shown, which may be an earlier month than now.
      const card = { ...values, ...(fromMonthStart.checked ? { effectiveFrom: periodStart } : {}) };
      const saved = await send("/v1/rate-card", session!, "PUT", card).catch(() => null);
      if (saved?.ok) return void load("Rate card added.");
      result.textContent = saved?.status === 409 ? "A rate card already starts at that time."
        : saved ? await failure(saved) : "The manager didn't answer.";
    });
    section.append(form, result);
    return section;
  }

  /** Dollars for a form field, blank for none. */
  const dollars = (value: number | null) => value === null ? "" : String(value / 1_000_000);

  async function budgetsSection(message = ""): Promise<HTMLElement> {
    const section = el("div", { class: "settings-form" });
    section.append(el("h3", {}, "Budgets"));
    const response = await fetch("/v1/budgets", { credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(9_000) })
      .catch(() => null);
    if (!response?.ok) {
      section.append(el("p", { class: "muted" }, "Budgets are unavailable right now."));
      return section;
    }
    const data = await response.json() as { budgets: BudgetView[] };
    if (message) section.append(el("p", { class: "muted", role: "status" }, message));
    const visible = data.budgets.filter(({ scope }) => scope.kind === "fleet" || !pool.value || scope.poolId === pool.value);
    for (const budget of visible) {
      const poolId = budget.scope.kind === "pool" ? budget.scope.poolId : null;
      const fleet = poolId === null;
      const path = fleet ? "/v1/budgets/fleet" : `/v1/budgets/pools/${poolId}`;
      const caps = fleet ? session?.capabilities.installation ?? [] : session?.capabilities.pool ?? [];
      const block = el("div", { class: "budget" });
      const name = fleet ? "Fleet (every pool)" : `Pool ${poolId}`;
      const state = budget.hold ? `${budget.hold.mode} hold` : budget.policy.limitMicrodollars === null ? "no budget" : budget.policy.mode;
      block.append(el("h4", {}, `${name} · ${state}`),
        el("p", {}, describeBudgetStanding(budget)));
      const status = el("p", { class: "muted", role: "status" });
      if (budget.hold && caps.includes("release-hold")) {
        const confirm = el("input", { type: "checkbox" });
        const release = el("button", { class: "button secondary", type: "button" }, "Release hold");
        release.addEventListener("click", async () => {
          if (!confirm.checked) {
            status.textContent = "Tick the box to confirm you have checked the spend and the schedule.";
            return;
          }
          const sent = await send(`${path}/release-hold`, session!, "POST", {
            confirmed: true, policyRevision: budget.policy.revision, holdGeneration: budget.holdGeneration,
          }).catch(() => null);
          const reasons: Record<string, string> = {
            "still-exhausted": "Spend is still at the limit; raise the budget first.",
            "usage-unavailable": "Usage isn't current yet; try again once it is measured.",
            conflict: "The budget changed; it has been reloaded.",
          };
          if (sent?.ok) return void load("Hold released. The next pass resumes the schedule.");
          const error = sent ? (await sent.json().catch(() => ({})) as { error?: string }).error : undefined;
          if (error === "conflict") return void load(reasons.conflict);
          status.textContent = (error && reasons[error]) ?? (sent ? await failure(sent) : "The manager didn't answer.");
        });
        block.append(field("I checked the spend and the runners that will start", confirm), release);
      }
      if (caps.includes("edit-budget-policy")) {
        const mode = el("select", { name: "mode" });
        for (const [value, label] of [["warn", "Warn only"], ["block", "Block new runners"], ["shutdown", "Drain and shut down"]]) {
          const item = el("option", { value }, label);
          item.selected = budget.policy.mode === value;
          mode.append(item);
        }
        const limit = el("input", { name: "limit", inputmode: "decimal", value: dollars(budget.policy.limitMicrodollars), placeholder: "none" });
        const reserve = el("input", { name: "reserve", inputmode: "decimal", value: dollars(budget.policy.reserveMicrodollars) });
        const warning = el("input", { name: "warning", inputmode: "decimal", value: dollars(budget.policy.warningMicrodollars), placeholder: "at the limit" });
        const allowance = el("input", { name: "allowance", inputmode: "decimal", value: dollars(budget.policy.runnerAllowanceMicrodollars) });
        const form = el("form", { class: "settings-actions" });
        form.append(field("When exhausted", mode), field("Monthly limit (USD)", limit, "Blank for no limit."),
          field("Safety reserve (USD)", reserve), field("Warn at (USD)", warning, "Blank warns at the limit."));
        if (fleet) form.append(field("Reserve per new runner (USD)", allowance, "Held until usage measures the runner."));
        form.append(el("button", { class: "button primary", type: "submit" }, "Save budget"));
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          const optional = (input: HTMLInputElement) => input.value.trim() === "" ? null : parseDollars(input.value);
          const values = {
            limitMicrodollars: optional(limit), reserveMicrodollars: parseDollars(reserve.value || "0"),
            warningMicrodollars: optional(warning), runnerAllowanceMicrodollars: fleet ? parseDollars(allowance.value || "0") : 0,
          };
          const bad = ([["limit", limit], ["warning", warning]] as const).some(([, input]) => input.value.trim() !== "" && parseDollars(input.value) === null)
            || values.reserveMicrodollars === null || values.runnerAllowanceMicrodollars === null;
          if (bad) {
            status.textContent = "Enter amounts in dollars, for example 250 or 0.05.";
            return;
          }
          const saved = await send(path, session!, "PUT", { revision: budget.policy.revision, mode: mode.value, ...values }).catch(() => null);
          if (saved?.ok) return void load("Budget saved. The control loop evaluates it now.");
          status.textContent = saved?.status === 409 ? "Someone else changed this budget; it has been reloaded."
            : saved ? await failure(saved) : "The manager didn't answer.";
          if (saved?.status === 409) void load();
        });
        block.append(form);
      }
      block.append(status);
      section.append(block);
    }
    if (!visible.length) section.append(el("p", { class: "muted" }, "No budgets you can see."));
    return section;
  }

  /** Someone is typing in, or has focused, a form in the panel. */
  const editing = () => container.dataset.dirty === "1" || body.contains(document.activeElement);

  /** The request number of a load someone asked for, while it is pending. A background refresh never supersedes it. */
  let foreground = 0;

  async function load(message = "", background = false) {
    if (background && foreground) return;
    const current = ++request;
    if (!background) foreground = current;
    const params = new URLSearchParams({ month: month.value });
    if (pool.value) params.set("pool", pool.value);
    const previous = status.textContent;
    if (!background) status.textContent = "Loading…";
    try {
      const response = await fetch(`/v1/usage?${params}`, {
        credentials: "same-origin", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(9_000),
      });
      if (current !== request) return;
      if (!response.ok) throw new Error("usage-unavailable");
      const data = await response.json() as UsageResponse;
      if (current !== request) return;
      const { estimate, provider } = data;
      const { totals } = estimate;
      const coverage = coveragePercent(totals);
      const summary = el("dl", { class: "usage-summary" });
      const add = (term: string, value: string) => summary.append(el("dt", {}, term), el("dd", {}, value));
      const unpricedHours = totals.unpricedPodMinutes / 60;
      add(data.period.current ? "Month to date" : "Month total", totals.unpricedPodMinutes === totals.completePodMinutes && totals.completePodMinutes > 0
        ? "Not priced"
        : `${formatMicrodollars(totals.cost.total)}${totals.unpricedPodMinutes ? ` · ${number.format(unpricedHours)} runner-hours not priced (no rate card)` : ""}`);
      if (data.period.current) add("Forecast", describeForecast(estimate));
      add("Usage through", estimate.measured ? dateTime.format(estimate.through) : "Nothing measured yet");
      add("Measured", coverage === null ? "No runners this month" : `${coverage}% of runner minutes${estimate.complete ? "" : " · gaps are not priced"}`);
      add("Bunny monthly cost", provider.monthlyCost === null ? "No samples" : `${number.format(provider.monthlyCost)} across ${provider.apps} app${provider.apps === 1 ? "" : "s"}`);
      add("Estimate", estimate.source === "validated-estimate" ? "Checked against Bunny's charges in the pilot" : "Not yet checked against Bunny's charges");

      const table = el("table");
      const thead = el("thead");
      thead.append(row(["Scope", "Runner-hours", "Core-hours", "Memory GB-hours", "Egress GB", "CPU", "Memory", "Egress", "Total"], true));
      const tbody = el("tbody");
      const line = (name: string, value: Totals) => row([
        name, number.format(value.runnerHours), number.format(value.coreHours), number.format(value.ramGbHours),
        number.format(value.egressGb), formatMicrodollars(value.cost.cpu), formatMicrodollars(value.cost.ram),
        formatMicrodollars(value.cost.egress), formatMicrodollars(value.cost.total),
      ]);
      for (const entry of estimate.pools) tbody.append(line(entry.poolId, entry));
      if (estimate.pools.length !== 1) tbody.append(line("All shown pools", totals));
      table.append(thead, tbody);
      const wrap = el("div", { class: "table-wrap", tabindex: "0", role: "region", "aria-label": "Usage by pool" });
      wrap.append(table);

      const notes = el("details");
      notes.append(el("summary", {}, "How this is estimated"), el("p", { class: "muted" }, provider.note));
      const list = el("ul");
      for (const text of data.assumptions) list.append(el("li", {}, text));
      notes.append(list);
      const budgets = await budgetsSection();
      if (current !== request) return;
      // A background refresh that finds someone editing leaves the panel, and its status, as they are.
      if (background && editing()) {
        status.textContent = previous;
        return;
      }
      body.replaceChildren(summary, wrap, budgets, notes, rateCardForm(data.rateCards, data.period.start));
      delete container.dataset.dirty;
      status.textContent = message || (estimate.lastCollectedAt ? `Last collected ${dateTime.format(estimate.lastCollectedAt)}` : "");
    } catch {
      if (current === request) status.textContent = "Usage is unavailable right now.";
    } finally {
      if (foreground === current) foreground = 0;
    }
  }

  for (const control of [month, pool]) control.addEventListener("change", () => void load());
  // Typing in a form marks the panel, so a background refresh doesn't replace what is being entered.
  body.addEventListener("input", () => { container.dataset.dirty = "1"; });
  let timer: ReturnType<typeof setInterval> | undefined;
  /** Reload unless someone is editing a form in the panel. */
  const refresh = () => {
    if (container.hidden || !session || editing()) return;
    void load("", true);
  };
  return {
    refresh,
    /** Show the panel for a session that may view usage, offering the pools it can see. */
    show(next: EditorSession, pools: ReadonlyArray<{ id: string; name: string }>) {
      const allowed = next.capabilities.installation.includes("view-usage") || next.capabilities.pool.includes("view-usage");
      if (!allowed) return this.hide();
      session = next;
      // Rebuild the month list when the month has rolled over since it was made.
      const months = recentMonths(Date.now());
      if (month.options[0]?.value !== months[0]) {
        const selected = month.value;
        month.replaceChildren(...months.map((value) => option(value, value)));
        if (months.includes(selected)) month.value = selected;
      }
      const selected = pool.value;
      pool.replaceChildren(option("", "All pools"), ...pools.map(({ id, name }) => option(id, name)));
      if ([...pool.options].some(({ value }) => value === selected)) pool.value = selected;
      container.hidden = false;
      void load();
      // Month-to-date figures move as usage is measured, so refresh every minute while visible.
      clearInterval(timer);
      timer = setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
    },
    hide() {
      clearInterval(timer);
      request++;
      delete container.dataset.dirty;
      session = null;
      container.hidden = true;
      body.replaceChildren();
      status.textContent = "";
    },
  };
}

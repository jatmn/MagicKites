import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import type { UsageTotals } from "../../packages/control/budget/usage.ts";
import { costsLabels, formatDisplaySizeLabel } from "./dashboard-labels.ts";
import {
  dashboardHref,
  usageTabs,
  type UsageTab,
} from "./dashboard-navigation.ts";
import { DialogHeading } from "./dialog-view.tsx";
import { Badge } from "./fleet-view.tsx";
import { Icon } from "./icons.tsx";
import { fetchJson, queries } from "./queries.ts";
import {
  failure,
  send,
  poolCapabilities,
  type EditorSession,
} from "./settings.ts";
import {
  activeRateCard,
  buildUsageCsv,
  buildUsageJson,
  bunnyDefaultRateCardFallback,
  computeBudgetRunway,
  coveragePercent,
  dailyBurnRate,
  describeBudgetStanding,
  describePricingSource,
  detectSpendAnomaly,
  formatMicrodollars,
  gbHourToRamBlock,
  parseDollars,
  ramBlockToGbHour,
  recentMonths,
  regionalEgress,
  regionalEgressForCode,
  type BudgetView,
  type DefaultRateCardView,
  type PoolJobInsightsView,
  type PricingSource,
  type RateCardHistoryView,
  type SpendAnomaly,
} from "./usage-model.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";
import { InfoTip } from "./ui/info-tip.tsx";
import { TabBar } from "./ui/tabs.tsx";
import {
  buildUsageHistoryCsv,
  UsageHistoryPanel,
  type HistoryReport,
} from "./usage-history.tsx";
import { AnalyticsDashboard } from "./history.tsx";
import { CardTitle } from "./ui/card.tsx";

export interface UsagePoolEntry extends UsageTotals {
  poolId: string;
  sizes?: Array<{ size: string } & UsageTotals>;
}

export interface UsageSizeEntry extends UsageTotals {
  size: string;
  pools?: Array<{ poolId: string } & UsageTotals>;
}

export interface UsageResponse {
  period: { start: number; end: number; current: boolean };
  estimate: {
    from?: number;
    through: number;
    totals: UsageTotals;
    pools: UsagePoolEntry[];
    sizes?: UsageSizeEntry[];
    regions?: Array<{ region: string } & UsageTotals>;
    days?: Array<{ dayStart: number } & UsageTotals>;
    complete: boolean;
    pricingSource?: PricingSource;
    forecast: {
      monthEndMicrodollars: number;
      lookbackDays: number;
      dailyAverageMicrodollars?: number;
    } | null;
    forecastUnavailable:
      "too-early" | "insufficient-coverage" | "unpriced" | null;
    source: "unverified" | "validated-estimate";
    measured: boolean;
    lastCollectedAt: number | null;
  };
  defaultRateCard?: DefaultRateCardView;
  rateCards: Array<{
    effectiveFrom: number;
    cpuCoreHour: number;
    ramBlockHour: number;
    egressGb: number;
    changedAt?: number;
  }>;
  rateCardHistory?: RateCardHistoryView[];
  provider: {
    monthlyCost: number | null;
    apps: number;
    observedAt: number | null;
    note: string;
  };
  jobInsights?: {
    source: "runner-reported";
    windowDays: number;
    from: number;
    to: number;
    pools: PoolJobInsightsView[];
  };
  assumptions: string[];
}

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const amount = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const monthName = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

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

const dollars = (value: number | null) =>
  value === null ? "" : String(value / 1_000_000);
const field = (fields: FormData, name: string) =>
  String(fields.get(name) ?? "");
const runnerHours = (minutes: number) =>
  `${number.format(minutes / 60)} runner hour${minutes === 60 ? "" : "s"}`;
const dollarHint = "Enter an amount in dollars, for example 250 or 0.05.";

/** A modal editor kept inside the usage panel, so background refreshes see it as an edit in progress. */
function UsageDialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => {
      if (element?.open) element.close();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="settings-dialog"
      aria-labelledby={heading}
      onClose={close}
    >
      <DialogHeading id={heading} close={() => dialog.current?.close()} cancel>
        {title}
      </DialogHeading>
      {children}
    </dialog>
  );
}

function MoneyField({
  label,
  hint,
  error,
  ...input
}: ComponentProps<"input"> & {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
}) {
  const id = useId();
  const describedBy =
    [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") ||
    undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...input}
      />
      {hint && (
        <p className="muted field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
  );
}

type NoticeTone = "info" | "success" | "warning" | "error";

function SaveFooter({
  label,
  status,
  tone = "error",
  inDialog = true,
}: {
  label: string;
  status: string;
  tone?: NoticeTone;
  inDialog?: boolean;
}) {
  return (
    <div className={inDialog ? "form-footer dialog-footer" : "form-footer"}>
      <ActionButton icon="save" type="submit" variant="default">
        {label}
      </ActionButton>
      <p className="notice" role="status" data-tone={tone}>
        {status}
      </p>
    </div>
  );
}

/** A save's result after the page reloads, brought into view where the edit started. */
function SavedNotice({
  text,
  tone = "success",
}: {
  text: string;
  tone?: NoticeTone;
}) {
  const target = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    target.current?.focus();
  }, []);
  return (
    <p
      className="notice"
      role="status"
      data-tone={tone}
      tabIndex={-1}
      ref={target}
    >
      {text}
    </p>
  );
}

function Prices({
  card,
}: {
  card: Pick<RateCardView, "cpuCoreHour" | "ramBlockHour" | "egressGb"> & {
    regionalEgress?: DefaultRateCardView["regionalEgress"];
    unknownRegionEgressGb?: number;
  };
}) {
  const regional = card.regionalEgress;
  const egressDisplay = regional
    ? `By region: EU/NA ${formatMicrodollars(regional["Europe and North America"])} · Asia/Oceania ${formatMicrodollars(regional["Asia and Oceania"])} · South America ${formatMicrodollars(regional["South America"])} · MEA & other ${formatMicrodollars(card.unknownRegionEgressGb ?? regional["Middle East and Africa"])}`
    : formatMicrodollars(card.egressGb);
  return (
    <dl className="price-list">
      <div>
        <dt>CPU, per core-hour</dt>
        <dd>{formatMicrodollars(card.cpuCoreHour)}</dd>
      </div>
      <div>
        <dt>Memory, per GB-hour</dt>
        <dd>{formatMicrodollars(ramBlockToGbHour(card.ramBlockHour))}</dd>
      </div>
      <div>
        <dt>
          Data sent out, per GB{" "}
          <InfoTip text={costsLabels.dataSentOutTooltip} />
        </dt>
        <dd>{egressDisplay}</dd>
      </div>
    </dl>
  );
}

export function RateCardForm({
  periodStart,
  hasExistingCards,
  defaultCard,
  replacing,
  editor,
  inDialog = true,
  dirty,
}: {
  periodStart: number;
  hasExistingCards: boolean;
  defaultCard: DefaultRateCardView;
  replacing?: RateCardView | undefined;
  editor: Editor;
  inDialog?: boolean | undefined;
  dirty?: (() => void) | undefined;
}) {
  const [status, setStatus] = useState<{ text: string; tone: NoticeTone }>({
    text: "",
    tone: "info",
  });
  const [errors, setErrors] = useState<Errors>({});
  const formRef = useRef<HTMLFormElement>(null);

  function prefillDefaults() {
    const form = formRef.current;
    if (!form) return;
    const set = (name: string, value: string) => {
      const input = form.elements.namedItem(name);
      if (input instanceof HTMLInputElement) input.value = value;
    };
    set("cpuCoreHour", dollars(defaultCard.cpuCoreHour));
    set("ramBlockHour", dollars(ramBlockToGbHour(defaultCard.ramBlockHour)));
    set("egressGb", dollars(defaultCard.egressGb));
    dirty?.();
    setErrors({});
    setStatus({
      text: "Filled in Bunny's standard USD prices (EU/NA data sent out $0.01/GB — raise this if your fleet runs in higher-cost regions). Check Bunny's pricing page before saving.",
      tone: "info",
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const parsedGbHour = parseDollars(field(fields, "ramBlockHour"));
    const values = {
      cpuCoreHour: parseDollars(field(fields, "cpuCoreHour")),
      ramBlockHour:
        parsedGbHour === null ? null : gbHourToRamBlock(parsedGbHour),
      egressGb: parseDollars(field(fields, "egressGb")),
    };
    const invalid = Object.fromEntries(
      Object.entries(values)
        .filter(([, value]) => value === null)
        .map(([name]) => [name, "Enter a price in dollars, for example 0.02."]),
    );
    setErrors(invalid);
    if (Object.keys(invalid).length) {
      setStatus({
        text: "Enter each price in dollars, for example 0.02.",
        tone: "error",
      });
      return;
    }
    const startChoice = field(fields, "start");
    const card = {
      ...values,
      ...(startChoice === "keep" && replacing
        ? { effectiveFrom: replacing.effectiveFrom }
        : startChoice === "month"
          ? { effectiveFrom: periodStart }
          : {}),
      ...(replacing ? { replaceEffectiveFrom: replacing.effectiveFrom } : {}),
    };
    const saved = await send(
      "/v1/rate-card",
      editor.session,
      "PUT",
      card,
    ).catch(() => null);
    if (!editor.active()) return;
    if (saved?.ok) {
      return editor.reload(
        replacing
          ? "Custom Bunny prices updated."
          : "Custom Bunny prices saved.",
        "rate-card",
      );
    }
    const conflictText =
      saved?.status === 409
        ? "Custom Bunny prices already start at that time. Change those prices or pick a different start time."
        : null;
    setStatus({
      text:
        conflictText ??
        (saved ? await failure(saved) : "MagicKites didn't respond."),
      tone: "error",
    });
  }

  return (
    <form
      ref={formRef}
      className="settings-form"
      noValidate
      onInput={dirty}
      onSubmit={(event) => void save(event)}
    >
      <p className="form-help">
        Check{" "}
        <a href={defaultCard.source} target="_blank" rel="noopener noreferrer">
          Bunny’s USD prices
        </a>{" "}
        before saving. Custom prices can be changed or removed later; earlier
        prices stay in history.{" "}
        <ActionButton
          icon="copy"
          type="button"
          variant="outline"
          onClick={prefillDefaults}
        >
          {costsLabels.fillStandardPrices}
        </ActionButton>
      </p>
      <div className="form-grid">
        <MoneyField
          label={costsLabels.cpuPerCoreHour}
          name="cpuCoreHour"
          placeholder="0.02"
          defaultValue={replacing ? dollars(replacing.cpuCoreHour) : undefined}
          error={errors.cpuCoreHour}
          hint="One CPU core in use for one hour."
        />
        <MoneyField
          label={costsLabels.memoryPerGbHour}
          name="ramBlockHour"
          placeholder="0.005"
          defaultValue={
            replacing
              ? dollars(ramBlockToGbHour(replacing.ramBlockHour))
              : undefined
          }
          error={errors.ramBlockHour}
          hint={costsLabels.memoryConversionHint}
        />
        <MoneyField
          label={costsLabels.dataSentOutPerGb}
          name="egressGb"
          placeholder="0.01"
          defaultValue={replacing ? dollars(replacing.egressGb) : undefined}
          error={errors.egressGb}
          hint="One custom price applies to all regions (overrides Bunny's regional prices). For a conservative budget, use the highest regional price in your fleet."
        />
      </div>
      <fieldset className="choice">
        <legend>The prices apply from</legend>
        {replacing && (
          <label>
            <input type="radio" name="start" value="keep" defaultChecked />
            <span>
              Keep existing start ({dateTime.format(replacing.effectiveFrom)}){" "}
              <small>
                Updates these custom prices in place and keeps the earlier ones
                in history.
              </small>
            </span>
          </label>
        )}
        <label>
          <input
            type="radio"
            name="start"
            value="month"
            defaultChecked={!replacing && !hasExistingCards}
          />
          <span>
            The start of {monthName.format(periodStart)} (UTC){" "}
            <small>
              Reprices usage from the start of the month until the next price
              change.
            </small>
          </span>
        </label>
        <label>
          <input
            type="radio"
            name="start"
            value="hour"
            defaultChecked={!replacing && hasExistingCards}
          />
          <span>
            The current hour{" "}
            <small>Usage measured earlier keeps its price.</small>
          </span>
        </label>
      </fieldset>
      <SaveFooter
        label={replacing ? costsLabels.changePrices : costsLabels.addPrices}
        status={status.text}
        tone={status.tone}
        inDialog={inDialog}
      />
    </form>
  );
}

function RateCardSection({
  defaultCard,
  customCards,
  history,
  latest,
  canEdit,
  add,
  replace,
  editor,
  inlineDirty,
  inlineClear,
  notice,
}: {
  defaultCard: DefaultRateCardView;
  customCards: readonly RateCardView[];
  history: readonly RateCardHistoryView[];
  latest?: RateCardView | undefined;
  canEdit: boolean;
  add: () => void;
  replace: (card: RateCardView) => void;
  editor: Editor;
  inlineDirty?: (() => void) | undefined;
  inlineClear?: (() => void) | undefined;
  notice?: string | undefined;
}) {
  const heading = useId();
  const [confirmRetire, setConfirmRetire] = useState<number | null>(null);
  const [retiring, setRetiring] = useState<number | null>(null);
  const [retireStatus, setRetireStatus] = useState<{
    text: string;
    tone: NoticeTone;
  }>({ text: "", tone: "info" });
  const now = Date.now();

  async function handleRetire(effectiveFrom: number) {
    setRetiring(effectiveFrom);
    setRetireStatus({ text: "", tone: "info" });
    const sent = await send("/v1/rate-card/retire", editor.session, "POST", {
      effectiveFrom,
    }).catch(() => null);
    if (!editor.active()) return;
    setRetiring(null);
    if (sent?.ok) {
      setConfirmRetire(null);
      inlineClear?.();
      return editor.reload(
        "Custom prices removed. Pricing reverted to earlier custom prices or Bunny's standard prices.",
        "rate-card",
      );
    }
    setRetireStatus({
      text: sent ? await failure(sent) : "MagicKites didn't respond.",
      tone: "error",
    });
  }

  return (
    <section className="panel-section" aria-labelledby={heading}>
      <div className="panel-section-heading">
        <div>
          <h3 id={heading}>
            {costsLabels.bunnyPrices}{" "}
            <InfoTip text={costsLabels.bunnyPricesTooltip} />
          </h3>
          <p className="muted">
            Usage is priced automatically with Bunny&apos;s standard prices. Add
            custom prices only if you need to override them.
          </p>
        </div>
        {canEdit && (
          <ActionButton icon="plus" variant="default" onClick={add}>
            {costsLabels.addPrices}
          </ActionButton>
        )}
      </div>
      {notice && <SavedNotice text={notice} tone="success" />}
      {retireStatus.text && (
        <p className="notice" role="status" data-tone={retireStatus.tone}>
          {retireStatus.text}
        </p>
      )}
      <div className="rate-card-list">
        <article className="rate-card-item" aria-label="Bunny standard prices">
          <div className="rate-card-head">
            <div className="rate-card-title">
              <h4>Bunny standard prices</h4>
              <Badge
                label={latest ? "Fallback" : "Active"}
                tone={latest ? "inactive" : "good"}
              />
            </div>
            <span className="muted">Verified {defaultCard.updatedAt}</span>
          </div>
          <p className="form-help">
            Built-in published USD prices from{" "}
            <a
              href={defaultCard.source}
              target="_blank"
              rel="noopener noreferrer"
            >
              Bunny’s USD prices
            </a>
            .{" "}
            {latest
              ? "Used automatically for any period without custom prices."
              : "Active for all usage unless you add custom prices."}
          </p>
          <Prices card={defaultCard} />
        </article>
        {customCards.map((card) => {
          const isCurrent = latest?.effectiveFrom === card.effectiveFrom;
          const isFuture = card.effectiveFrom > now;
          const badge = isCurrent
            ? { label: "Active", tone: "active" }
            : isFuture
              ? { label: "Upcoming", tone: "attention" }
              : { label: "Earlier", tone: "inactive" };
          const confirming = confirmRetire === card.effectiveFrom;
          const busy = retiring === card.effectiveFrom;
          return (
            <article
              key={card.effectiveFrom}
              className="rate-card-item"
              aria-label={`Custom prices from ${dateTime.format(card.effectiveFrom)}`}
            >
              <div className="rate-card-head">
                <div className="rate-card-title">
                  <h4>
                    {isFuture ? "Scheduled custom prices" : "Custom prices"}
                  </h4>
                  <Badge label={badge.label} tone={badge.tone} />
                </div>
                {canEdit && (
                  <div className="rate-card-actions icon-group icon-group-row">
                    <IconButton
                      icon="edit"
                      size="row"
                      label="Change custom prices"
                      tooltip="Change"
                      onClick={() => replace(card)}
                      disabled={busy}
                    />
                    {!confirming && (
                      <IconButton
                        icon="delete"
                        size="row"
                        tone="danger"
                        label="Remove custom prices"
                        tooltip="Remove"
                        onClick={() => {
                          setConfirmRetire(card.effectiveFrom);
                          setRetireStatus({ text: "", tone: "info" });
                          inlineDirty?.();
                        }}
                        disabled={busy}
                      />
                    )}
                  </div>
                )}
              </div>
              <p className="form-help">
                {isFuture
                  ? `Takes effect ${dateTime.format(card.effectiveFrom)}.`
                  : isCurrent
                    ? `In effect since ${dateTime.format(card.effectiveFrom)}. Overrides Bunny's standard prices from then on.`
                    : `In effect from ${dateTime.format(card.effectiveFrom)} until the next custom prices.`}
              </p>
              <Prices card={card} />
              {confirming && (
                <div
                  className="notice rate-card-confirm"
                  data-tone="warning"
                  role="status"
                >
                  <span>
                    Remove these custom prices? Pricing for this period will
                    fall back to earlier custom prices or Bunny&apos;s standard
                    prices, and this entry stays in history.
                  </span>
                  <div className="rate-card-actions">
                    <ActionButton
                      icon="delete"
                      type="button"
                      variant="destructive"
                      disabled={busy}
                      onClick={() => void handleRetire(card.effectiveFrom)}
                    >
                      {busy ? "Removing…" : "Confirm remove"}
                    </ActionButton>
                    <ActionButton
                      icon="close"
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setConfirmRetire(null);
                        inlineClear?.();
                      }}
                    >
                      Cancel
                    </ActionButton>
                  </div>
                </div>
              )}
            </article>
          );
        })}
        {customCards.length === 0 && (
          <p className="muted">
            No custom prices saved.
            {canEdit
              ? " Use Add custom prices if you have negotiated prices or want a single data price for all regions."
              : ""}
          </p>
        )}
      </div>
      {history.length > 0 && (
        <details className="panel-section">
          <summary>Previous custom prices ({history.length})</summary>
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Previous custom prices"
          >
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Effective from</th>
                  <th scope="col" className="numeric">
                    CPU
                  </th>
                  <th scope="col" className="numeric">
                    Memory
                  </th>
                  <th scope="col" className="numeric">
                    Data sent out
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Archived</th>
                </tr>
              </thead>
              <tbody>
                {history.map((entry) => (
                  <tr key={entry.id}>
                    <th scope="row">{dateTime.format(entry.effectiveFrom)}</th>
                    <td className="numeric">
                      {formatMicrodollars(entry.cpuCoreHour)}
                    </td>
                    <td className="numeric">
                      {formatMicrodollars(ramBlockToGbHour(entry.ramBlockHour))}
                    </td>
                    <td className="numeric">
                      {formatMicrodollars(entry.egressGb)}
                    </td>
                    <td>
                      <Badge
                        label={
                          entry.status === "replaced" ? "Changed" : "Removed"
                        }
                        tone="inactive"
                      />
                    </td>
                    <td>{dateTime.format(entry.retiredAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

function budgetName(budget: BudgetView) {
  return budget.scope.kind === "fleet"
    ? "Fleet (every pool)"
    : `Pool ${budget.scope.poolId}`;
}

function budgetState(budget: BudgetView): { label: string; tone?: string } {
  if (budget.hold) {
    return {
      label:
        budget.hold.mode === "shutdown"
          ? costsLabels.budgetStates.shutdownHold
          : costsLabels.budgetStates.blockHold,
      tone: "critical",
    };
  }
  if (budget.policy.limitMicrodollars === null)
    return { label: costsLabels.budgetStates.noBudget, tone: "inactive" };
  if (budget.exhausted)
    return { label: costsLabels.budgetStates.exhausted, tone: "critical" };
  if (budget.warning)
    return { label: costsLabels.budgetStates.pastWarning, tone: "attention" };
  if (budget.usageStatus !== "fresh") {
    return budget.policy.mode === "warn"
      ? { label: costsLabels.budgetStates.missingUsage, tone: "attention" }
      : { label: costsLabels.budgetStates.waiting, tone: "attention" };
  }
  return { label: costsLabels.budgetStates.withinBudget, tone: "good" };
}

const modeLabels: Record<BudgetView["policy"]["mode"], string> =
  costsLabels.budgetModes;

function BudgetDialog({
  budget,
  currentPeriodStart,
  editor,
  dirty,
  close,
}: {
  budget: BudgetView;
  currentPeriodStart?: number | undefined;
  editor: Editor;
  dirty?: (() => void) | undefined;
  close: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [holdStatus, setHoldStatus] = useState("");
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const modeId = useId();
  const poolId = budget.scope.kind === "pool" ? budget.scope.poolId : null;
  const fleet = poolId === null;
  const path = fleet
    ? "/v1/budgets/fleet"
    : `/v1/budgets/pools/${encodeURIComponent(poolId)}`;
  const capabilities =
    budget.scope.kind === "fleet"
      ? editor.session.capabilities.installation
      : poolCapabilities(editor.session, budget.scope.poolId);

  async function releaseHold() {
    if (!confirmed) {
      setHoldStatus(
        "Tick the box to confirm you have checked the spending and the schedule.",
      );
      return;
    }
    const sent = await send(`${path}/release-hold`, editor.session, "POST", {
      confirmed: true,
      policyRevision: budget.policy.revision,
      holdGeneration: budget.holdGeneration,
    }).catch(() => null);
    if (!editor.active()) return;
    const reasons: Record<string, string> = {
      "still-exhausted":
        "Spending is still at the limit; raise the budget first.",
      "usage-unavailable":
        "Cost data isn't current yet; try again once it updates.",
      conflict: "Someone else changed this budget; it has been reloaded.",
    };
    if (sent?.ok) return editor.reload(costsLabels.stopLifted, "budgets");
    const error = sent
      ? (
          (await sent
            .clone()
            .json()
            .catch(() => ({}))) as { error?: string }
        ).error
      : undefined;
    if (!editor.active()) return;
    if (error === "conflict")
      return editor.reload(
        reasons.conflict,
        "budgets",
        "Someone else changed this budget. The page couldn't refresh to show it, so use Refresh before trying again.",
      );
    setHoldStatus(
      (error && reasons[error]) ??
        (sent ? await failure(sent) : "MagicKites didn't respond."),
    );
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const optional = (name: string) =>
      field(fields, name).trim() === ""
        ? null
        : parseDollars(field(fields, name));
    const values = {
      limitMicrodollars: optional("limit"),
      reserveMicrodollars: parseDollars(field(fields, "reserve") || "0"),
      warningMicrodollars: optional("warning"),
      runnerAllowanceMicrodollars: fleet
        ? parseDollars(field(fields, "allowance") || "0")
        : 0,
    };
    const invalid: Errors = {};
    for (const name of ["limit", "warning"]) {
      if (field(fields, name).trim() !== "" && optional(name) === null)
        invalid[name] = dollarHint;
    }
    if (values.reserveMicrodollars === null) invalid.reserve = dollarHint;
    if (values.runnerAllowanceMicrodollars === null)
      invalid.allowance = dollarHint;
    setErrors(invalid);
    if (Object.keys(invalid).length) {
      setStatus("Enter amounts in dollars, for example 250 or 0.05.");
      return;
    }
    const saved = await send(path, editor.session, "PUT", {
      revision: budget.policy.revision,
      mode: field(fields, "mode"),
      ...values,
    }).catch(() => null);
    if (!editor.active()) return;
    if (saved?.ok) return editor.reload(costsLabels.budgetSaved, "budgets");
    if (saved?.status === 409)
      return editor.reload(
        "Someone else changed this budget; it has been reloaded.",
        "budgets",
        "Someone else changed this budget. The page couldn't refresh to show it, so use Refresh before trying again.",
      );
    setStatus(saved ? await failure(saved) : "MagicKites didn't respond.");
  }

  return (
    <UsageDialog title={`Budget · ${budgetName(budget)}`} close={close}>
      <p className="form-help">
        {describeBudgetStanding(budget, currentPeriodStart)}
      </p>
      {budget.hold && capabilities.includes("release-hold") && (
        <section className="dialog-section">
          <h3>{costsLabels.liftStop}</h3>
          <label className="field-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => {
                dirty?.();
                setConfirmed(event.target.checked);
              }}
            />
            I checked the spending and the runners that will start
          </label>
          <div className="form-footer">
            <ActionButton
              icon="shield-check"
              variant="default"
              onClick={() => void releaseHold()}
            >
              {costsLabels.liftStop}
            </ActionButton>
            <p className="notice" role="status" data-tone="error">
              {holdStatus}
            </p>
          </div>
        </section>
      )}
      {capabilities.includes("edit-budget-policy") && (
        <form
          className="settings-form"
          noValidate
          onInput={dirty}
          onSubmit={(event) => void save(event)}
        >
          <div className="form-grid">
            <div className="field">
              <label htmlFor={modeId}>When the budget runs out</label>
              <select id={modeId} name="mode" defaultValue={budget.policy.mode}>
                {Object.entries(modeLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <MoneyField
              label="Monthly limit (USD)"
              name="limit"
              defaultValue={dollars(budget.policy.limitMicrodollars)}
              placeholder="No limit"
              hint="Leave blank for no limit."
              error={errors.limit}
            />
            <MoneyField
              label="Warn at (USD)"
              name="warning"
              defaultValue={dollars(budget.policy.warningMicrodollars)}
              placeholder="At the limit"
              hint="Leave blank to warn at the limit."
              error={errors.warning}
            />
            <MoneyField
              label={costsLabels.safetyMargin}
              name="reserve"
              defaultValue={dollars(budget.policy.reserveMicrodollars)}
              hint={costsLabels.safetyMarginTooltip}
              error={errors.reserve}
            />
            {fleet && (
              <MoneyField
                label={costsLabels.setAsidePerRunner}
                name="allowance"
                defaultValue={dollars(
                  budget.policy.runnerAllowanceMicrodollars,
                )}
                hint={costsLabels.setAsideTooltip}
                error={errors.allowance}
              />
            )}
          </div>
          <SaveFooter label="Save budget" status={status} />
        </form>
      )}
    </UsageDialog>
  );
}

function BudgetRow({
  budget,
  currentPeriodStart,
  editor,
  edit,
}: {
  budget: BudgetView;
  currentPeriodStart?: number | undefined;
  editor: Editor;
  edit: () => void;
}) {
  const fleet = budget.scope.kind === "fleet";
  const capabilities =
    budget.scope.kind === "fleet"
      ? editor.session.capabilities.installation
      : poolCapabilities(editor.session, budget.scope.poolId);
  const canEdit = capabilities.includes("edit-budget-policy");
  const canRelease =
    budget.hold !== null && capabilities.includes("release-hold");
  const {
    limitMicrodollars,
    warningMicrodollars,
    reserveMicrodollars,
    runnerAllowanceMicrodollars,
  } = budget.policy;
  const state = budgetState(budget);
  const action = canEdit ? "Edit" : costsLabels.liftStop;
  return (
    <tr>
      <th scope="row">{budgetName(budget)}</th>
      <td>
        <Badge label={state.label} tone={state.tone} />
        <small>{describeBudgetStanding(budget, currentPeriodStart)}</small>
        {budget.usageStatus === "fresh" &&
          budget.usage &&
          limitMicrodollars !== null &&
          limitMicrodollars > 0 && (
            <meter
              min={0}
              max={limitMicrodollars}
              value={Math.min(
                budget.usage.spendMicrodollars,
                limitMicrodollars,
              )}
              aria-label={`Budget used · ${number.format((budget.usage.spendMicrodollars / limitMicrodollars) * 100)}%`}
            />
          )}
      </td>
      <td>
        {limitMicrodollars === null ? "—" : modeLabels[budget.policy.mode]}
      </td>
      <td className="numeric">
        {limitMicrodollars === null
          ? "—"
          : warningMicrodollars === null
            ? "At the limit"
            : formatMicrodollars(warningMicrodollars)}
      </td>
      <td className="numeric">
        {formatMicrodollars(reserveMicrodollars)}
        {fleet && runnerAllowanceMicrodollars > 0 && (
          <small>
            + {formatMicrodollars(runnerAllowanceMicrodollars)} per new runner
          </small>
        )}
      </td>
      <td>
        {(canEdit || canRelease) && (
          <div className="row-actions icon-group icon-group-row">
            <IconButton
              icon={canEdit ? "edit" : "shield-check"}
              size="row"
              label={`${action} budget for ${budgetName(budget)}`}
              tooltip={action}
              onClick={edit}
            />
          </div>
        )}
      </td>
    </tr>
  );
}

function Budgets({
  budgets,
  currentPeriodStart,
  pool,
  editor,
  dirty,
  notice,
}: {
  budgets: BudgetView[] | null;
  currentPeriodStart?: number | undefined;
  pool: string;
  editor: Editor;
  dirty?: (() => void) | undefined;
  notice?: string | undefined;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const heading = useId();
  const key = (budget: BudgetView) =>
    budget.scope.kind === "fleet" ? "fleet" : `pool:${budget.scope.poolId}`;
  const visible = budgets?.filter(
    ({ scope }) => scope.kind === "fleet" || !pool || scope.poolId === pool,
  );
  const open = visible?.find((budget) => key(budget) === editing);
  return (
    <section className="panel-section" aria-labelledby={heading}>
      <div className="panel-section-heading">
        <h3 id={heading}>Budgets</h3>
        <p className="muted">
          Monthly spending limits, based on estimated costs.
        </p>
      </div>
      {notice && <SavedNotice text={notice} />}
      {visible ? (
        visible.length ? (
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Budgets"
          >
            <table className="data-table">
              <thead>
                <tr>
                  {[
                    "Scope",
                    costsLabels.budgetStatusColumn,
                    "When it runs out",
                    "Warn at",
                    "Safety margin",
                    "",
                  ].map((label, index) => (
                    <th
                      key={index}
                      scope="col"
                      className={
                        index === 3 || index === 4 ? "numeric" : undefined
                      }
                    >
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map((budget) => (
                  <BudgetRow
                    key={key(budget)}
                    budget={budget}
                    currentPeriodStart={currentPeriodStart}
                    editor={editor}
                    edit={() => setEditing(key(budget))}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No budgets available.</p>
        )
      ) : (
        <p className="muted">Budgets are unavailable right now.</p>
      )}
      {open && (
        <BudgetDialog
          budget={open}
          currentPeriodStart={currentPeriodStart}
          editor={editor}
          dirty={dirty}
          close={() => {
            setEditing(null);
            editor.discard();
          }}
        />
      )}
    </section>
  );
}

function UsageRow({
  name,
  totals,
  priced,
  showJobs,
  subrow = false,
  expandable = false,
  expanded = false,
  onToggle,
}: {
  name: string;
  totals: UsageTotals;
  priced: boolean;
  showJobs: boolean;
  subrow?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const cost = (metric: keyof UsageTotals["cost"]) => {
    const minutes = totals.pricedMinutes[metric === "total" ? "any" : metric];
    return minutes ? formatMicrodollars(totals.cost[metric]) : "—";
  };
  return (
    <tr className={subrow ? "usage-subrow" : undefined}>
      <th scope="row" className={subrow ? "usage-subrow-label" : undefined}>
        {expandable && onToggle ? (
          <button
            type="button"
            className="usage-expand-toggle"
            aria-expanded={expanded}
            title={expanded ? `Collapse ${name}` : `Expand ${name}`}
            onClick={onToggle}
          >
            <Icon
              name={expanded ? "chevron-down" : "chevron-right"}
              size={14}
            />{" "}
            {name}
          </button>
        ) : (
          name
        )}
      </th>
      <td className="numeric">{number.format(totals.runnerHours)}</td>
      {showJobs && (
        <td className="numeric">{number.format(totals.jobs ?? 0)}</td>
      )}
      <td className="numeric">{number.format(totals.coreHours)}</td>
      <td className="numeric">{number.format(totals.ramGbHours)}</td>
      <td className="numeric">{number.format(totals.egressGb)}</td>
      {priced &&
        (totals.pricedMinutes.any ? (
          (["cpu", "ram", "egress", "total"] as const).map((metric) => (
            <td key={metric} className="numeric">
              {cost(metric)}
            </td>
          ))
        ) : (
          <td colSpan={4} className="table-note">
            {totals.unpricedPodMinutes ? costsLabels.noPriceSet : "No data yet"}
          </td>
        ))}
    </tr>
  );
}

function buildSizeGroupsFromPools(
  pools: readonly UsagePoolEntry[],
): UsageSizeEntry[] {
  const map = new Map<string, Array<{ poolId: string } & UsageTotals>>();
  for (const pool of pools) {
    for (const sizeEntry of pool.sizes ?? []) {
      const list = map.get(sizeEntry.size) ?? [];
      list.push({ ...sizeEntry, poolId: pool.poolId });
      map.set(sizeEntry.size, list);
    }
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([size, poolEntries]) => {
      const sum: UsageTotals = {
        coreHours: 0,
        ramBlockHours: 0,
        ramGbHours: 0,
        egressGb: 0,
        runnerHours: 0,
        jobs: 0,
        expectedPodMinutes: 0,
        completePodMinutes: 0,
        unpricedPodMinutes: 0,
        pricedMinutes: { any: 0, cpu: 0, ram: 0, egress: 0 },
        cost: { cpu: 0, ram: 0, egress: 0, total: 0 },
      };
      for (const entry of poolEntries) {
        sum.coreHours += entry.coreHours;
        sum.ramBlockHours += entry.ramBlockHours;
        sum.ramGbHours += entry.ramGbHours;
        sum.egressGb += entry.egressGb;
        sum.jobs = (sum.jobs ?? 0) + (entry.jobs ?? 0);
        sum.expectedPodMinutes += entry.expectedPodMinutes;
        sum.completePodMinutes += entry.completePodMinutes;
        sum.unpricedPodMinutes += entry.unpricedPodMinutes;
        sum.pricedMinutes.any += entry.pricedMinutes.any;
        sum.pricedMinutes.cpu += entry.pricedMinutes.cpu;
        sum.pricedMinutes.ram += entry.pricedMinutes.ram;
        sum.pricedMinutes.egress += entry.pricedMinutes.egress;
        sum.cost.cpu += entry.cost.cpu;
        sum.cost.ram += entry.cost.ram;
        sum.cost.egress += entry.cost.egress;
        sum.cost.total += entry.cost.total;
      }
      sum.runnerHours = sum.expectedPodMinutes / 60;
      return { size, ...sum, pools: poolEntries };
    });
}

export type UsageGroupBy = "pool" | "size";

export function UsageTable({
  estimate,
  hideUnpricedNote = false,
  initialGroupBy = "pool",
}: {
  estimate: UsageResponse["estimate"];
  hideUnpricedNote?: boolean;
  initialGroupBy?: UsageGroupBy;
}) {
  const [groupBy, setGroupBy] = useState<UsageGroupBy>(initialGroupBy);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const { totals } = estimate;
  const priced = totals.pricedMinutes.any > 0;
  const sizeGroups =
    estimate.sizes && estimate.sizes.length > 0
      ? estimate.sizes
      : buildSizeGroupsFromPools(estimate.pools);
  const hasSizes =
    sizeGroups.length > 0 ||
    estimate.pools.some((entry) => (entry.sizes?.length ?? 0) > 0);
  const showJobs =
    totals.jobs !== undefined ||
    estimate.pools.some((entry) => entry.jobs !== undefined);
  const columns: ReadonlyArray<{ label: string; tooltip?: string }> = [
    { label: groupBy === "size" ? "Size / Pool" : "Scope" },
    costsLabels.columns.runnerHours,
    ...(showJobs ? [{ label: "Jobs" }] : []),
    costsLabels.columns.cpuHours,
    costsLabels.columns.memoryGbHours,
    costsLabels.columns.dataSentOutGb,
    ...(priced
      ? [
          { label: "CPU" },
          { label: "Memory" },
          { label: "Data sent out" },
          { label: "Total" },
        ]
      : []),
  ];
  const toggleGroup = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const activeGroupBy: UsageGroupBy = hasSizes ? groupBy : "pool";

  return (
    <>
      {hasSizes && (
        <div className="usage-group-bar">
          <span className="muted">Group by:</span>
          <div
            className="quick-filters"
            role="group"
            aria-label="Group costs by"
          >
            <button
              type="button"
              className="filter-pill"
              aria-pressed={activeGroupBy === "pool"}
              onClick={() => setGroupBy("pool")}
            >
              Pool
            </button>
            <button
              type="button"
              className="filter-pill"
              aria-pressed={activeGroupBy === "size"}
              onClick={() => setGroupBy("size")}
            >
              Size
            </button>
          </div>
        </div>
      )}
      <div
        className="table-wrap"
        tabIndex={0}
        role="region"
        aria-label={
          activeGroupBy === "size" ? "Costs by size" : "Costs by pool"
        }
      >
        <table className="data-table">
          <thead>
            <tr>
              {columns.map(({ label, tooltip }, index) => (
                <th
                  key={label}
                  scope="col"
                  className={index ? "numeric" : undefined}
                >
                  {label}
                  {tooltip && (
                    <>
                      {" "}
                      <InfoTip text={tooltip} />
                    </>
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {activeGroupBy === "pool"
              ? estimate.pools.flatMap((entry) => {
                  const subSizes = entry.sizes ?? [];
                  const expandable = subSizes.length > 0;
                  const key = `pool:${entry.poolId}`;
                  const expanded = expandable && !collapsed.has(key);
                  return [
                    <UsageRow
                      key={key}
                      name={entry.poolId}
                      totals={entry}
                      priced={priced}
                      showJobs={showJobs}
                      expandable={expandable}
                      expanded={expanded}
                      onToggle={() => toggleGroup(key)}
                    />,
                    ...(expanded
                      ? subSizes.map((sub) => (
                          <UsageRow
                            key={`${key}:${sub.size}`}
                            name={formatDisplaySizeLabel(sub.size)}
                            totals={sub}
                            priced={priced}
                            showJobs={showJobs}
                            subrow
                          />
                        ))
                      : []),
                  ];
                })
              : sizeGroups.flatMap((entry) => {
                  const subPools = entry.pools ?? [];
                  const expandable = subPools.length > 0;
                  const key = `size:${entry.size}`;
                  const expanded = expandable && !collapsed.has(key);
                  return [
                    <UsageRow
                      key={key}
                      name={formatDisplaySizeLabel(entry.size)}
                      totals={entry}
                      priced={priced}
                      showJobs={showJobs}
                      expandable={expandable}
                      expanded={expanded}
                      onToggle={() => toggleGroup(key)}
                    />,
                    ...(expanded
                      ? subPools.map((sub) => (
                          <UsageRow
                            key={`${key}:${sub.poolId}`}
                            name={sub.poolId}
                            totals={sub}
                            priced={priced}
                            showJobs={showJobs}
                            subrow
                          />
                        ))
                      : []),
                  ];
                })}
          </tbody>
          {(activeGroupBy === "pool"
            ? estimate.pools.length !== 1
            : sizeGroups.length !== 1) && (
            <tfoot>
              <UsageRow
                name="All shown pools"
                totals={totals}
                priced={priced}
                showJobs={showJobs}
              />
            </tfoot>
          )}
        </table>
      </div>
      {!priced ? (
        !totals.unpricedPodMinutes ? (
          <p className="usage-footnote">
            Costs aren’t shown: these runners have no measurements to price yet.
          </p>
        ) : (
          !hideUnpricedNote && (
            <p className="usage-footnote">
              Costs aren’t shown: no Bunny prices cover this usage.
            </p>
          )
        )
      ) : (
        totals.unpricedPodMinutes > 0 && (
          <p className="usage-footnote">
            {runnerHours(totals.unpricedPodMinutes)} had no price set and{" "}
            {totals.unpricedPodMinutes === 60 ? "isn't" : "aren't"} priced.
          </p>
        )
      )}
    </>
  );
}

function forecastTile(
  estimate: UsageResponse["estimate"],
): [ReactNode, ReactNode] {
  if (estimate.forecast) {
    const days = estimate.forecast.lookbackDays;
    return [
      formatMicrodollars(estimate.forecast.monthEndMicrodollars),
      `By month end, if the last ${days} complete day${days === 1 ? "" : "s"} continue`,
    ];
  }
  return [
    "No forecast",
    estimate.forecastUnavailable === "too-early"
      ? "Needs a full measured day this month"
      : estimate.forecastUnavailable === "unpriced"
        ? "Some recent usage has no price set"
        : "Recent days have too many measurement gaps",
  ];
}

function UsageSummary({
  data,
  hasRateCard,
}: {
  data: UsageResponse;
  hasRateCard: boolean;
}) {
  const { estimate, provider } = data;
  const { totals } = estimate;
  const coverage = coveragePercent(totals);
  const priced = totals.pricedMinutes.any > 0;
  if (coverage === null && provider.monthlyCost === null) {
    return <p className="muted">No runner measurements for this month.</p>;
  }
  const tiles: Array<{
    term: string;
    help?: string;
    value: [ReactNode, ReactNode];
    empty: boolean;
  }> = [];
  if (priced) {
    tiles.push({
      term: data.period.current
        ? "Estimated month to date"
        : "Estimated month total",
      empty: false,
      value: [
        formatMicrodollars(totals.cost.total),
        `${runnerHours(totals.pricedMinutes.any)} priced${
          totals.unpricedPodMinutes
            ? ` · ${runnerHours(totals.unpricedPodMinutes)} without prices`
            : ""
        }`,
      ],
    });
    if (data.period.current) {
      tiles.push({
        term: "Forecast",
        value: forecastTile(estimate),
        empty: !estimate.forecast,
      });
    }
  }
  if (coverage !== null) {
    tiles.push({
      term: "Measured",
      empty: false,
      value: [
        `${coverage}%`,
        `of runner minutes${estimate.complete ? "" : " · gaps aren't priced"}`,
      ],
    });
    if (!priced) {
      tiles.push({
        term: costsLabels.columns.runnerHours.label,
        empty: false,
        value: [
          number.format(totals.runnerHours),
          `${number.format(totals.coreHours)} core-h · ${number.format(totals.ramGbHours)} GB-h memory`,
        ],
      });
    }
  }
  if (provider.monthlyCost !== null) {
    tiles.push({
      term: costsLabels.bunnyBillThisMonth,
      help: costsLabels.bunnyBillTooltip,
      empty: false,
      value: [
        amount.format(provider.monthlyCost),
        `Bunny’s own figure, across ${provider.apps} app${provider.apps === 1 ? "" : "s"}`,
      ],
    });
  }
  return (
    <>
      <dl className="stat-tiles">
        {tiles.map(({ term, help, value: [value, detail], empty }) => (
          <div key={term}>
            <dt>
              {term}
              {help && (
                <>
                  {" "}
                  <InfoTip text={help} />
                </>
              )}
            </dt>
            <dd className={empty ? "stat-empty" : undefined}>
              {value}
              <small>{detail}</small>
            </dd>
          </div>
        ))}
      </dl>
      <p className="usage-footnote">
        {estimate.measured
          ? `Usage through ${dateTime.format(estimate.through)}`
          : costsLabels.noDataYet}
        {" · "}
        {describePricingSource(estimate.pricingSource, hasRateCard)}
        {" · "}
        {estimate.source === "validated-estimate"
          ? costsLabels.matchesBillTesting
          : costsLabels.notCheckedAgainstBill}
        {!priced && hasRateCard && totals.unpricedPodMinutes > 0
          ? ` · ${runnerHours(totals.unpricedPodMinutes)} measured before these prices took effect`
          : ""}
      </p>
    </>
  );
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
export function SpendAnomalyBanner({
  anomaly,
}: {
  anomaly: SpendAnomaly | null;
}) {
  if (!anomaly) return null;
  return (
    <div className="notice" data-tone="warning" role="alert">
      <strong>
        Spend anomaly detected on {utcDate(anomaly.dayStart)} UTC:
      </strong>{" "}
      {formatMicrodollars(anomaly.spendMicrodollars)} (
      {anomaly.multiplier.toFixed(1)}x vs trailing {anomaly.baselineDays}-day
      average of {formatMicrodollars(anomaly.baselineAverageMicrodollars)}, +
      {formatMicrodollars(anomaly.deltaMicrodollars)}).
    </div>
  );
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
    projectedMonthEndMicrodollars:
      data.estimate.forecast?.monthEndMicrodollars ?? null,
    nowMs: data.estimate.through,
    periodEndMs: data.period.end,
  });

  const daysLeftText =
    runway.status === "exceeded"
      ? "Budget used up"
      : runway.daysUntilExhaustion === null
        ? limit === null
          ? "No limit set"
          : burn === 0
            ? "No daily spending"
            : "Needs 1 complete day"
        : `${number.format(runway.daysUntilExhaustion)} day${runway.daysUntilExhaustion === 1 ? "" : "s"}`;

  const runwayDetail =
    runway.status === "exceeded"
      ? `Over limit by ${formatMicrodollars(Math.max(0, data.estimate.totals.cost.total - (limit ?? 0)))}`
      : runway.status === "projected-overrun"
        ? `Projected +${formatMicrodollars(runway.projectedOverrunMicrodollars)} over limit before month end`
        : runway.status === "on-track"
          ? `On track · ${number.format(runway.daysRemainingInPeriod)} days left in UTC month`
          : `${number.format(runway.daysRemainingInPeriod)} days left in UTC month`;

  const projectionText =
    runway.projectedMonthEndMicrodollars !== null
      ? limit !== null
        ? `${formatMicrodollars(runway.projectedMonthEndMicrodollars)} / ${formatMicrodollars(limit)}`
        : formatMicrodollars(runway.projectedMonthEndMicrodollars)
      : "—";

  return (
    <section
      className="panel-section"
      aria-label={costsLabels.spendingPaceHeading}
    >
      <div className="panel-section-heading">
        <h3>{costsLabels.spendingPaceHeading}</h3>
        {runway.status === "projected-overrun" && (
          <Badge label="Over pace" tone="attention" />
        )}
        {runway.status === "exceeded" && (
          <Badge label="Over budget" tone="critical" />
        )}
        {runway.status === "on-track" && <Badge label="On track" tone="good" />}
      </div>
      {(runway.status === "projected-overrun" ||
        runway.status === "exceeded") && (
        <div
          className="notice"
          data-tone={runway.status === "exceeded" ? "error" : "warning"}
          role="status"
        >
          {runway.status === "exceeded"
            ? `Month-to-date spending (${formatMicrodollars(data.estimate.totals.cost.total)}) has reached the ${formatMicrodollars(limit!)} monthly budget.`
            : `${runway.dailyBurnRateMicrodollars !== null ? `At ${formatMicrodollars(runway.dailyBurnRateMicrodollars)}/day, spending` : "Spending"} is projected to reach ${formatMicrodollars(runway.projectedMonthEndMicrodollars!)} (+${formatMicrodollars(runway.projectedOverrunMicrodollars)} over the ${formatMicrodollars(limit!)} limit) by month end${runway.daysUntilExhaustion !== null ? `, running out in ${number.format(runway.daysUntilExhaustion)} day${runway.daysUntilExhaustion === 1 ? "" : "s"}` : ""}.`}
        </div>
      )}
      <dl className="stat-tiles">
        <div>
          <dt>{costsLabels.spentPerDay}</dt>
          <dd
            className={
              runway.dailyBurnRateMicrodollars === null
                ? "stat-empty"
                : undefined
            }
          >
            {runway.dailyBurnRateMicrodollars === null
              ? "No data yet"
              : `${formatMicrodollars(runway.dailyBurnRateMicrodollars)}/day`}
            <small>
              {data.estimate.forecast
                ? `Last ${data.estimate.forecast.lookbackDays} complete UTC day${data.estimate.forecast.lookbackDays === 1 ? "" : "s"}`
                : "From recent complete UTC days"}
            </small>
          </dd>
        </div>
        <div>
          <dt>Projected vs budget</dt>
          <dd
            className={
              runway.projectedMonthEndMicrodollars === null
                ? "stat-empty"
                : undefined
            }
          >
            {projectionText}
            <small>
              {limit !== null ? (
                budget?.scope.kind === "pool" ? (
                  `Pool ${budget.scope.poolId} monthly limit`
                ) : (
                  "Fleet monthly limit"
                )
              ) : (
                <>
                  Set a monthly limit in{" "}
                  <a href={dashboardHref({ section: "usage", tab: "budgets" })}>
                    Budgets
                  </a>
                </>
              )}
            </small>
          </dd>
        </div>
        <div>
          <dt>{costsLabels.daysUntilRunsOut}</dt>
          <dd
            className={
              runway.status === "insufficient-data" ? "stat-empty" : undefined
            }
          >
            {daysLeftText}
            <small>{runwayDetail}</small>
          </dd>
        </div>
      </dl>
    </section>
  );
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
  return (
    <section className="panel-section" aria-label="Daily spend trend">
      <div className="panel-section-heading">
        <h3>Daily spending (UTC)</h3>
        <p className="muted">
          Highest day {formatMicrodollars(maxCost)} · hover bars for CPU /
          Memory / Data sent out
        </p>
      </div>
      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block h-36 w-full"
          role="img"
          aria-label={`Daily estimated spending across ${days.length} UTC day${days.length === 1 ? "" : "s"}, peaking at ${formatMicrodollars(maxCost)}`}
        >
          <line
            x1={0}
            y1={padTop + plotHeight}
            x2={width}
            y2={padTop + plotHeight}
            stroke="var(--border)"
            strokeWidth={1}
          />
          {days.map((entry, index) => {
            const ratio = entry.cost.total / maxCost;
            const barHeight =
              entry.cost.total > 0 ? Math.max(3, ratio * plotHeight) : 1;
            const x = index * slotWidth + (slotWidth - barWidth) / 2;
            const y = padTop + plotHeight - barHeight;
            const isAnomaly =
              anomaly !== null && entry.dayStart === anomaly.dayStart;
            const date = utcDate(entry.dayStart);
            const tooltip = `${date} UTC · Total ${formatMicrodollars(entry.cost.total)} (CPU ${formatMicrodollars(entry.cost.cpu)}, Memory ${formatMicrodollars(entry.cost.ram)}, Data sent out ${formatMicrodollars(entry.cost.egress)})${isAnomaly ? ` · Spike (${anomaly.multiplier.toFixed(1)}× usual)` : ""}`;
            return (
              <g key={entry.dayStart}>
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
              </g>
            );
          })}
          <text x={2} y={height - 4} fontSize={10} fill="var(--muted)">
            {firstLabel}
          </text>
          {days.length > 1 && (
            <text
              x={width - 2}
              y={height - 4}
              fontSize={10}
              textAnchor="end"
              fill="var(--muted)"
            >
              {lastLabel}
            </text>
          )}
        </svg>
      </div>
    </section>
  );
}

/** Regional cost and data sent out breakdown with Bunny published regional prices. */
export function RegionalUsageTable({
  regions,
  priced,
}: {
  regions: ReadonlyArray<{ region: string } & UsageTotals>;
  priced: boolean;
}) {
  if (!regions.length) return null;
  const sorted = [...regions].sort(
    (a, b) => b.cost.total - a.cost.total || a.region.localeCompare(b.region),
  );
  return (
    <section className="panel-section" aria-label="Costs by region">
      <div className="panel-section-heading">
        <h3>{costsLabels.regionalHeading}</h3>
        <p className="muted">
          {costsLabels.regionalSubtext}{" "}
          <a
            href={regionalEgress.source}
            target="_blank"
            rel="noopener noreferrer"
          >
            Bunny&apos;s regional prices
          </a>
        </p>
      </div>
      <div
        className="table-wrap"
        tabIndex={0}
        role="region"
        aria-label="Regional breakdown"
      >
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Region</th>
              <th scope="col" className="numeric">
                CPU
              </th>
              <th scope="col" className="numeric">
                Memory
              </th>
              <th scope="col" className="numeric">
                {costsLabels.columns.dataSentOutGb.label}{" "}
                <InfoTip text={costsLabels.columns.dataSentOutGb.tooltip} />
              </th>
              {priced && (
                <th scope="col" className="numeric">
                  Estimated cost
                </th>
              )}
              <th scope="col">{costsLabels.bunnyPriceByRegion}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((entry) => {
              const tier = regionalEgressForCode(entry.region);
              return (
                <tr key={entry.region}>
                  <th scope="row">{entry.region}</th>
                  <td className="numeric">
                    {priced && entry.pricedMinutes.cpu
                      ? formatMicrodollars(entry.cost.cpu)
                      : `${number.format(entry.coreHours)} core-h`}
                  </td>
                  <td className="numeric">
                    {priced && entry.pricedMinutes.ram
                      ? formatMicrodollars(entry.cost.ram)
                      : `${number.format(entry.ramGbHours)} GB-h`}
                  </td>
                  <td className="numeric">{number.format(entry.egressGb)}</td>
                  {priced && (
                    <td className="numeric">
                      {entry.pricedMinutes.any
                        ? formatMicrodollars(entry.cost.total)
                        : "—"}
                    </td>
                  )}
                  <td>
                    {tier
                      ? `${formatMicrodollars(tier.microdollarsPerGb)}/GB · ${tier.zone}`
                      : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function UsageTabs({
  activeTab,
  onSelectTab,
}: {
  activeTab: UsageTab;
  onSelectTab: (tab: UsageTab) => void;
}) {
  return (
    <TabBar
      tabs={usageTabs}
      activeTab={activeTab}
      onSelectTab={onSelectTab}
      hrefFor={(id) => dashboardHref({ section: "usage", tab: id })}
      idPrefix="usage"
      ariaLabel="Costs sections"
      className="usage-tabs"
      tabClassName="usage-tab"
    />
  );
}

function CostOverTimeDisclosure({
  pools,
  billing,
}: {
  pools: readonly { id: string; name: string }[];
  billing: { from: number; to: number; pool: string; live: boolean };
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="panel-section"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Cost over time</summary>
      {open && (
        <AnalyticsDashboard pools={pools} active canSeeCost billing={billing} />
      )}
    </details>
  );
}

export function UsageDetails({
  data,
  budgets,
  currentPeriodStart,
  pool,
  tab,
  onSelectTab: _onSelectTab,
  editor,
  dirty,
  inlineDirty,
  inlineClear,
  notice,
  costOverTime,
}: {
  data: UsageResponse;
  budgets: BudgetView[] | null;
  currentPeriodStart?: number | undefined;
  pool: string;
  tab: UsageTab;
  onSelectTab: (tab: UsageTab) => void;
  editor: Editor;
  dirty: () => void;
  inlineDirty?: (() => void) | undefined;
  inlineClear?: (() => void) | undefined;
  notice: Notice | null;
  costOverTime?:
    | {
        pools: readonly { id: string; name: string }[];
        billing: { from: number; to: number; pool: string; live: boolean };
      }
    | undefined;
}) {
  const [rateDialog, setRateDialog] = useState<
    { mode: "add" } | { mode: "replace"; card: RateCardView } | null
  >(null);
  const now = Date.now();
  const defaultCard = data.defaultRateCard ?? bunnyDefaultRateCardFallback;
  const latest = activeRateCard(data.rateCards, now);
  const canEditRates =
    editor.session.capabilities.installation.includes("edit-budget-policy");
  const priced = data.estimate.totals.pricedMinutes.any > 0;
  const days = data.estimate.days ?? [];
  const regions = data.estimate.regions ?? [];
  const anomaly = priced
    ? detectSpendAnomaly(days, data.estimate.through)
    : null;
  const activeBudget =
    budgets?.find((b) =>
      pool
        ? b.scope.kind === "pool" && b.scope.poolId === pool
        : b.scope.kind === "fleet",
    ) ?? null;

  return (
    <div className="usage-details">
      <div
        role="tabpanel"
        id="usage-panel-overview"
        aria-labelledby="usage-tab-overview"
        className="usage-tab-panel"
        hidden={tab !== "overview"}
      >
        {data.estimate.from != null &&
          data.estimate.from > data.period.start && (
            <p className="muted">
              Partial month. Retained measurements start{" "}
              {dateTime.format(data.estimate.from)}.
            </p>
          )}
        <SpendAnomalyBanner anomaly={anomaly} />
        <UsageSummary data={data} hasRateCard={Boolean(latest)} />
        {priced && <BudgetRunwayStrip data={data} budget={activeBudget} />}
        {priced && days.length > 0 && (
          <DailySpendChart days={days} anomaly={anomaly} />
        )}
        {priced && costOverTime && (
          <CostOverTimeDisclosure
            pools={costOverTime.pools}
            billing={costOverTime.billing}
          />
        )}
        <details className="panel-section">
          <summary>How this is estimated</summary>
          <p className="muted">{data.provider.note}</p>
          <ul>
            {data.assumptions.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </details>
      </div>
      <div
        role="tabpanel"
        id="usage-panel-by-pool"
        aria-labelledby="usage-tab-by-pool"
        className="usage-tab-panel"
        hidden={tab !== "by-pool"}
      >
        {data.estimate.totals.expectedPodMinutes > 0 ? (
          <UsageTable estimate={data.estimate} />
        ) : (
          <p className="muted">
            {pool
              ? `No runner usage recorded for pool ${pool} in this month.`
              : "No runner usage recorded for this month."}
          </p>
        )}
      </div>
      <div
        role="tabpanel"
        id="usage-panel-by-region"
        aria-labelledby="usage-tab-by-region"
        className="usage-tab-panel"
        hidden={tab !== "by-region"}
      >
        {regions.length > 0 ? (
          <RegionalUsageTable regions={regions} priced={priced} />
        ) : (
          <section className="panel-section" aria-label="Costs by region">
            <div className="panel-section-heading">
              <h3>{costsLabels.regionalHeading}</h3>
              <p className="muted">
                <a
                  href={regionalEgress.source}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Bunny&apos;s regional prices
                </a>{" "}
                shown for comparison.
              </p>
            </div>
            <p className="muted">
              {pool
                ? `No regional usage recorded for pool ${pool} in this month.`
                : "No regional usage recorded for this month."}
            </p>
          </section>
        )}
      </div>
      <div
        role="tabpanel"
        id="usage-panel-budgets"
        aria-labelledby="usage-tab-budgets"
        className="usage-tab-panel"
        hidden={tab !== "budgets"}
      >
        <Budgets
          budgets={budgets}
          currentPeriodStart={currentPeriodStart}
          pool={pool}
          editor={editor}
          dirty={dirty}
          notice={notice?.section === "budgets" ? notice.text : undefined}
        />
      </div>
      <div
        role="tabpanel"
        id="usage-panel-rates"
        aria-labelledby="usage-tab-rates"
        className="usage-tab-panel"
        hidden={tab !== "rates"}
      >
        <RateCardSection
          defaultCard={defaultCard}
          customCards={data.rateCards}
          history={data.rateCardHistory ?? []}
          latest={latest}
          canEdit={canEditRates}
          add={() => setRateDialog({ mode: "add" })}
          replace={(card) => setRateDialog({ mode: "replace", card })}
          editor={editor}
          inlineDirty={inlineDirty ?? dirty}
          inlineClear={inlineClear}
          notice={notice?.section === "rate-card" ? notice.text : undefined}
        />
      </div>
      {rateDialog && (
        <UsageDialog
          title={
            rateDialog.mode === "replace"
              ? costsLabels.changePrices
              : costsLabels.addPrices
          }
          close={() => {
            setRateDialog(null);
            editor.discard();
          }}
        >
          <RateCardForm
            periodStart={data.period.start}
            hasExistingCards={data.rateCards.length > 0}
            defaultCard={defaultCard}
            replacing={
              rateDialog.mode === "replace" ? rateDialog.card : undefined
            }
            editor={editor}
            dirty={dirty}
          />
        </UsageDialog>
      )}
    </div>
  );
}

type UsageRoot = { render(node: ReactNode): void; unmount(): void };
export interface CreateUsageOptions {
  createContainerRoot?: (container: HTMLElement) => UsageRoot;
}

/** Usage refreshes in the background only while nobody is editing the current response. */
export function createUsage(
  container: HTMLElement,
  options?: CreateUsageOptions,
) {
  const root = (options?.createContainerRoot ?? createRoot)(container);
  let session: EditorSession | null = null;
  let pools: readonly { id: string; name: string }[] = [];
  let months: string[] = [];
  let month = "";
  let pool = "";
  let tab: UsageTab = "overview";
  let status = "";
  let notice: Notice | null = null;
  let history: HistoryReport | null = null;
  let report: {
    data: UsageResponse;
    budgets: BudgetView[] | null;
    currentPeriodStart?: number | undefined;
    pool: string;
  } | null = null;
  let request = 0;
  let accessGeneration = 0;
  let renderKey = 0;
  let foreground = 0;
  let inlineDirty = false;
  let dialogDirty = false;
  let active = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const editing = () =>
    inlineDirty ||
    dialogDirty ||
    container.querySelector(".settings-form:focus-within, dialog[open]") !==
      null;

  function setTab(next: UsageTab) {
    if (tab === next) return;
    const leavingHistory = tab === "history";
    tab = next;
    for (const dialog of container.querySelectorAll<HTMLDialogElement>(
      "dialog[open]",
    ))
      dialog.close();
    if (leavingHistory) {
      request++;
      foreground = 0;
      status = "";
      if (
        report &&
        (report.pool !== pool ||
          utcDate(report.data.period.start).slice(0, 7) !== month)
      )
        report = null;
    }
    if (active && session && (tab === "history" || (leavingHistory && !report)))
      void load();
    else render();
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
    const monthSlug = new Date(report.data.period.start)
      .toISOString()
      .slice(0, 7);
    const scopeSlug = report.pool ? `-${report.pool}` : "";
    if (format === "csv") {
      downloadText(
        `usage-${monthSlug}${scopeSlug}.csv`,
        buildUsageCsv(report.data),
        "text/csv;charset=utf-8",
      );
    } else {
      downloadText(
        `usage-${monthSlug}${scopeSlug}.json`,
        buildUsageJson(report.data),
        "application/json;charset=utf-8",
      );
    }
  }

  function render() {
    if (!session) return;
    const lifetime = accessGeneration;
    const currentEditor = () => active && accessGeneration === lifetime;
    const editor: Editor = {
      session,
      active: currentEditor,
      reload: (message, section, unread) => {
        if (currentEditor()) void load(message, false, section, unread);
      },
      discard: () => {
        if (accessGeneration === lifetime) dialogDirty = false;
      },
    };
    const costOverTime =
      active &&
      report &&
      report.pool === pool &&
      new Date(report.data.period.start).toISOString().slice(0, 7) === month
        ? {
            pools,
            billing: {
              from: report.data.estimate.from ?? report.data.period.start,
              to: Math.min(
                Math.floor(Date.now() / 300_000) * 300_000,
                report.data.period.end,
              ),
              pool: report.pool,
              live: report.data.period.current,
            },
          }
        : undefined;
    root.render(
      <>
        <div className="usage-header">
          <CardTitle>{costsLabels.pageTitle}</CardTitle>
          <p className="muted usage-status" role="status">
            {status}
          </p>
        </div>
        <div className="usage-toolbar">
          <div className="filters panel-filters">
            {tab !== "history" && (
              <label>
                Month (UTC)
                <select
                  value={month}
                  onChange={(event) => {
                    month = event.target.value;
                    void load();
                  }}
                >
                  {months.map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                  {month && !months.includes(month) && (
                    <option value={month}>{month} · History</option>
                  )}
                </select>
              </label>
            )}
            <label>
              Pool
              <select
                value={pool}
                onChange={(event) => {
                  pool = event.target.value;
                  void load();
                }}
              >
                <option value="">All pools</option>
                {pools.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {tab === "history" ? (
            <IconButton
              icon="export-csv"
              size="toolbar"
              label="Export usage history as CSV"
              tooltip="Export history CSV"
              disabled={!history?.months.length}
              onClick={() => {
                if (history)
                  downloadText(
                    `usage-history${pool ? "-" + pool : ""}.csv`,
                    buildUsageHistoryCsv(history),
                    "text/csv;charset=utf-8",
                  );
              }}
            />
          ) : (
            <div className="export-actions icon-group icon-group-toolbar">
              <IconButton
                icon="export-csv"
                size="toolbar"
                label="Export costs as CSV"
                tooltip="Export CSV"
                disabled={!report}
                onClick={() => exportReport("csv")}
              />
              <IconButton
                icon="export-json"
                size="toolbar"
                label="Export costs as JSON"
                tooltip="Export JSON"
                disabled={!report}
                onClick={() => exportReport("json")}
              />
            </div>
          )}
        </div>
        <UsageTabs activeTab={tab} onSelectTab={selectTab} />
        {tab === "history" && (
          <div
            role="tabpanel"
            id="usage-panel-history"
            aria-labelledby="usage-tab-history"
            className="usage-tab-panel"
          >
            {history && (
              <UsageHistoryPanel
                key={pool}
                data={history}
                open={(selected, poolId) => {
                  month = selected;
                  if (poolId) pool = poolId;
                  selectTab("overview");
                }}
              />
            )}
          </div>
        )}
        {report && (
          <UsageDetails
            key={renderKey}
            {...report}
            tab={tab}
            onSelectTab={selectTab}
            editor={editor}
            dirty={() => {
              dialogDirty = true;
            }}
            inlineDirty={() => {
              inlineDirty = true;
            }}
            inlineClear={() => {
              inlineDirty = false;
            }}
            notice={notice}
            costOverTime={costOverTime}
          />
        )}
      </>,
    );
  }

  /** A write's result when the page couldn't read back what it changed. */
  const unconfirmed = (message: string, unread?: string) =>
    unread ??
    `${message} The page couldn't refresh, so the figures below may be out of date. Use Refresh to update them.`;

  async function load(
    message = "",
    background = false,
    section?: Section,
    unread?: string,
    force = false,
  ) {
    if (!active || !session || (background && foreground)) return;
    const current = ++request;
    const scope = pool;
    const isHistory = tab === "history";
    if (!background) {
      if (isHistory) history = null;
      foreground = current;
      status = "Loading…";
      render();
    }
    const params = new URLSearchParams(
      isHistory ? { history: "1" } : { month },
    );
    if (!isHistory && !months.includes(month)) params.set("history", "1");
    if (scope) params.set("pool", scope);
    const queryKey = [
      "manager-usage",
      isHistory ? "history" : month,
      scope,
    ] as const;
    try {
      if (section || force) {
        // Rate changes and refreshed usage affect both tabs and every pool.
        queries.removeQueries({ queryKey: ["manager-usage"] });
      }
      if (isHistory) {
        const data = await queries.fetchQuery({
          queryKey,
          staleTime: background || force ? 0 : 60_000,
          queryFn: ({ signal }) =>
            fetchJson<HistoryReport>(`/v1/usage?${params}`, signal),
        });
        if (current !== request) return;
        history = data;
        if (force && !editing()) report = null;
        status = "";
        render();
        return;
      }
      const result = await queries.fetchQuery({
        queryKey,
        staleTime: background || section || force ? 0 : 30_000,
        queryFn: async ({ signal }) => {
          const [data, budgets] = await Promise.all([
            fetchJson<UsageResponse>(`/v1/usage?${params}`, signal),
            fetchJson<{
              period?: { start: number; end: number };
              budgets: BudgetView[];
            }>("/v1/budgets", signal).catch(() => null),
          ]);
          return {
            data,
            budgets: budgets?.budgets ?? null,
            currentPeriodStart:
              budgets?.period?.start ??
              (data.period.current ? data.period.start : undefined),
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
      notice =
        section && message
          ? { section, text: readBack ? message : unconfirmed(message, unread) }
          : null;
      status =
        (!section && message) ||
        (result.data.estimate.lastCollectedAt
          ? `Last collected ${dateTime.format(result.data.estimate.lastCollectedAt)}`
          : "");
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
      status = "Costs aren't available right now.";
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
    if (active && !container.hidden && session && !editing())
      void load("", true, undefined, undefined, true);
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
        for (const dialog of container.querySelectorAll<HTMLDialogElement>(
          "dialog[open]",
        ))
          dialog.close();
        inlineDirty = false;
        dialogDirty = false;
      } else {
        timer = setInterval(() => {
          if (!document.hidden) refresh();
        }, 60_000);
      }
      if (active && session && !foreground && !editing()) void load();
      else render();
    },
    show(next: EditorSession, choices: typeof pools) {
      const allowed =
        next.capabilities.installation.includes("view-usage") ||
        next.capabilities.pool.includes("view-usage");
      if (!allowed) {
        this.hide();
        return;
      }
      session = next;
      pools = choices;
      months = recentMonths(Date.now());
      if (
        !months.includes(month) &&
        !history?.months.some((row) => row.month === month)
      )
        month = months[0]!;
      if (!pools.some(({ id }) => id === pool)) pool = "";
      container.hidden = false;
      if (active) {
        void load();
        clearInterval(timer);
        timer = setInterval(() => {
          if (!document.hidden) refresh();
        }, 60_000);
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
      history = null;
      status = "";
      notice = null;
      container.hidden = true;
      root.render(null);
    },
  };
}

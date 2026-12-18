import { useId, useState, type ComponentProps, type FormEvent } from "react";
import { costsLabels } from "./dashboard-labels.ts";
import {
  failure,
  send,
  poolCapabilities,
  type EditorSession,
} from "./settings.ts";
import {
  describeBudgetStanding,
  parseDollars,
  type BudgetView,
} from "./usage-model.ts";
import {
  ActionButton,
  Alert,
  Button,
  Checkbox,
  DataTable,
  type DataTableColumn,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  FormField,
  FormSection,
  Input,
  Label,
  NativeSelect,
  StatusBadge,
  DetailsSheet,
  TechnicalDetails,
  type TechnicalDetailItem,
  type StatusTone,
} from "./ui/index.ts";
import { formatMicrodollars } from "./format.ts";

export interface BudgetEditor {
  session: EditorSession;
  active: () => boolean;
  reload: (message: string, conflict?: boolean) => void;
  open: () => void;
  discard: () => void;
}

type Errors = Partial<Record<string, string>>;

const dollars = (value: number | null) =>
  value === null ? "" : String(value / 1_000_000);
const field = (fields: FormData, name: string) =>
  String(fields.get(name) ?? "");
const dollarHint = "Enter an amount in dollars, for example 250 or 0.05.";
function MoneyField({
  label,
  hint,
  error,
  ...input
}: ComponentProps<"input"> & {
  label: string;
  hint: string;
  error?: string | undefined;
}) {
  const id = useId();
  return (
    <FormField label={label} htmlFor={id} help={hint} error={error}>
      <Input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        aria-invalid={!!error}
        aria-describedby={error ? id + "-error" : id + "-help"}
        {...input}
      />
    </FormField>
  );
}

function budgetName(budget: BudgetView) {
  return budget.scope.kind === "fleet"
    ? "Fleet (every pool)"
    : `Pool ${budget.scope.poolId}`;
}

function budgetState(budget: BudgetView): { label: string; tone: StatusTone } {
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
  close,
}: {
  budget: BudgetView;
  currentPeriodStart?: number | undefined;
  editor: BudgetEditor;
  close: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [holdStatus, setHoldStatus] = useState("");
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState(false);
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
      setHoldStatus("Confirm the spending and runner schedule first.");
      return;
    }
    setPending(true);
    const sent = await send(`${path}/release-hold`, editor.session, "POST", {
      confirmed: true,
      policyRevision: budget.policy.revision,
      holdGeneration: budget.holdGeneration,
    }).catch(() => null);
    if (!editor.active()) return;
    setPending(false);
    const reasons = {
      "still-exhausted": "Raise the limit before lifting the stop.",
      "usage-unavailable": "Retry when costs are current.",
      conflict: "Budget changed elsewhere. Latest values loaded.",
    };
    if (sent?.ok) return editor.reload(costsLabels.stopLifted);
    const error = sent
      ? (
          (await sent
            .clone()
            .json()
            .catch(() => ({}))) as { error?: string }
        ).error
      : undefined;
    if (!editor.active()) return;
    if (error === "conflict") return editor.reload(reasons.conflict, true);
    setHoldStatus(
      (error === "still-exhausted" || error === "usage-unavailable"
        ? reasons[error]
        : undefined) ??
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
    setPending(true);
    const saved = await send(path, editor.session, "PUT", {
      revision: budget.policy.revision,
      mode: field(fields, "mode"),
      ...values,
    }).catch(() => null);
    if (!editor.active()) return;
    setPending(false);
    if (saved?.ok) return editor.reload(costsLabels.budgetSaved);
    if (saved?.status === 409)
      return editor.reload(
        "Budget changed elsewhere. Latest values loaded.",
        true,
      );
    setStatus(saved ? await failure(saved) : "MagicKites didn't respond.");
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Budget · {budgetName(budget)}</DialogTitle>
        </DialogHeader>
        <TechnicalDetails
          label="Policy details"
          items={policyDetails(budget, currentPeriodStart)}
        />
        {budget.hold && capabilities.includes("release-hold") && (
          <FormSection
            title={costsLabels.liftStop}
            footer={
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => void releaseHold()}
              >
                {costsLabels.liftStop}
              </Button>
            }
          >
            <Label>
              <Checkbox
                checked={confirmed}
                onCheckedChange={(value) => setConfirmed(value === true)}
              />
              I checked the spending and the runners that will start
            </Label>
            {holdStatus && <Alert tone="critical">{holdStatus}</Alert>}
          </FormSection>
        )}
        {capabilities.includes("edit-budget-policy") && (
          <form noValidate onSubmit={(event) => void save(event)}>
            <FormSection
              title="Monthly budget"
              footer={
                <ActionButton
                  icon="save"
                  type="submit"
                  variant="default"
                  disabled={pending}
                >
                  Save budget
                </ActionButton>
              }
            >
              <FormField htmlFor={modeId} label="When the budget runs out">
                <NativeSelect
                  id={modeId}
                  name="mode"
                  defaultValue={budget.policy.mode}
                >
                  {Object.entries(modeLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              </FormField>
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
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

              {status && <Alert tone="critical">{status}</Alert>}
            </FormSection>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function policyDetails(
  budget: BudgetView,
  currentPeriodStart: number | undefined,
): TechnicalDetailItem[] {
  const policy = budget.policy;
  return [
    {
      label: "Standing",
      value: describeBudgetStanding(budget, currentPeriodStart),
    },
    {
      label: "Warn at",
      value:
        policy.warningMicrodollars === null
          ? "At the limit"
          : formatMicrodollars(policy.warningMicrodollars),
    },
    {
      label: "Safety margin",
      value: formatMicrodollars(policy.reserveMicrodollars),
    },
    {
      label: "Per new runner",
      value: formatMicrodollars(budget.effectiveAllowanceMicrodollars),
    },
  ];
}
const keyFor = (budget: BudgetView) =>
  budget.scope.kind === "fleet" ? "fleet" : "pool:" + budget.scope.poolId;

function budgetColumns(
  editor: BudgetEditor,
  currentPeriodStart: number | undefined,
  setEditing: (b: BudgetView) => void,
): DataTableColumn<BudgetView>[] {
  return [
    { id: "scope", header: "Scope", cell: budgetName },
    {
      id: "status",
      header: "Status",
      cell: (b) => {
        const state = budgetState(b);
        return <StatusBadge tone={state.tone}>{state.label}</StatusBadge>;
      },
    },
    {
      id: "limit",
      header: "Monthly limit",
      align: "right",
      cell: (b) =>
        b.policy.limitMicrodollars === null
          ? "No limit"
          : formatMicrodollars(b.policy.limitMicrodollars),
    },
    {
      id: "spent",
      header: "Spent",
      align: "right",
      cell: (b) =>
        b.usage ? formatMicrodollars(b.usage.spendMicrodollars) : "—",
    },
    {
      id: "mode",
      header: "At limit",
      cell: (b) => modeLabels[b.policy.mode],
    },
    {
      id: "details",
      header: "Details",
      cell: (b) => (
        <DetailsSheet
          label="Policy details"
          triggerLabel={"Policy details for " + budgetName(b)}
          title={"Budget · " + budgetName(b)}
          items={policyDetails(b, currentPeriodStart)}
        />
      ),
    },
    {
      id: "action",
      header: "Action",
      cell: (b) => {
        const allowed =
          b.scope.kind === "fleet"
            ? editor.session.capabilities.installation
            : poolCapabilities(editor.session, b.scope.poolId);
        const edit = allowed.includes("edit-budget-policy");
        if (!edit && (!b.hold || !allowed.includes("release-hold")))
          return null;
        const label = edit ? "Edit" : costsLabels.liftStop;
        return (
          <ActionButton
            icon={edit ? "edit" : "shield-check"}
            variant="outline"
            aria-label={label + " budget for " + budgetName(b)}
            onClick={() => {
              editor.open();
              setEditing(b);
            }}
          >
            {label}
          </ActionButton>
        );
      },
    },
  ];
}

export function Budgets({
  budgets,
  currentPeriodStart,
  pool,
  editor,
}: {
  budgets: BudgetView[];
  currentPeriodStart?: number | undefined;
  pool: string;
  editor: BudgetEditor;
}) {
  const [editing, setEditing] = useState<BudgetView | null>(null);
  const visible = budgets.filter(
    ({ scope }) => scope.kind === "fleet" || !pool || scope.poolId === pool,
  );
  return (
    <>
      <DataTable
        rows={visible}
        rowKey={keyFor}
        caption="Monthly budgets"
        empty={{ message: "No budgets match this pool." }}
        unavailableNote={
          visible.some((b) => !b.usage)
            ? { message: "Missing spend has no recorded usage." }
            : undefined
        }
        columns={budgetColumns(editor, currentPeriodStart, setEditing)}
      />
      {editing && (
        <BudgetDialog
          budget={editing}
          currentPeriodStart={currentPeriodStart}
          editor={editor}
          close={() => {
            setEditing(null);
            editor.discard();
          }}
        />
      )}
    </>
  );
}

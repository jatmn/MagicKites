import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { costsLabels } from "./dashboard-labels.ts";
import { fetchJson, queries } from "./queries.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import {
  activeRateCard,
  bunnyDefaultRateCardFallback,
  gbHourToRamBlock,
  parseDollars,
  ramBlockToGbHour,
  type DefaultRateCardView,
} from "./usage-model.ts";
import type { UsageResponse } from "./usage.tsx";
import {
  ActionButton,
  Alert,
  DataTable,
  DetailList,
  Disclosure,
  EmptyState,
  FormField,
  FormSection,
  Input,
  NativeSelect,
  StatusBadge,
  TechnicalDetails,
  UnavailableState,
} from "./ui/index.ts";
import { formatMicrodollarsPrecise, dateTime, utcMonthYear } from "./format.ts";

type Pricing = Pick<
  UsageResponse,
  "period" | "defaultRateCard" | "rateCards" | "rateCardHistory"
>;
type Price = Pricing["rateCards"][number];
const dollars = (value: number) => String(value / 1_000_000);
const memory = (card: Price) =>
  formatMicrodollarsPrecise(ramBlockToGbHour(card.ramBlockHour));
const priceFields = [
  [
    "cpuCoreHour",
    costsLabels.cpuPerCoreHour,
    "0.02",
    "One CPU core in use for one hour.",
  ],
  [
    "ramBlockHour",
    costsLabels.memoryPerGbHour,
    "0.005",
    costsLabels.memoryConversionHint,
  ],
  [
    "egressGb",
    costsLabels.dataSentOutPerGb,
    "0.01",
    "This overrides regional prices, so use your highest regional price for a conservative budget.",
  ],
] as const;

export function RateCardForm({
  periodStart,
  hasExistingCards,
  defaultCard,
  replacing,
  pending,
  save,
  cancel,
}: {
  periodStart: number;
  hasExistingCards: boolean;
  defaultCard: DefaultRateCardView;
  replacing?: Price | undefined;
  pending: boolean;
  save: (body: object) => void;
  cancel: () => void;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [invalid, setInvalid] = useState<string[]>([]);
  const [filled, setFilled] = useState(false);
  function prefill() {
    for (const [key] of priceFields) {
      const input = form.current?.elements.namedItem(key);
      if (input instanceof HTMLInputElement)
        input.value = dollars(
          key === "ramBlockHour"
            ? ramBlockToGbHour(defaultCard[key])
            : defaultCard[key],
        );
    }
    setFilled(true);
    setInvalid([]);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const values = Object.fromEntries(
      priceFields.map(([key]) => [
        key,
        parseDollars(String(fields.get(key) ?? "")),
      ]),
    );
    const missing = Object.keys(values).filter((key) => values[key] == null);
    setInvalid(missing);
    if (missing.length || values.ramBlockHour == null) return;
    const start = fields.get("start");
    save({
      ...values,
      ramBlockHour: gbHourToRamBlock(values.ramBlockHour),
      ...(start === "keep" && replacing
        ? { effectiveFrom: replacing.effectiveFrom }
        : start === "month"
          ? { effectiveFrom: periodStart }
          : {}),
      ...(replacing ? { replaceEffectiveFrom: replacing.effectiveFrom } : {}),
    });
  }
  return (
    <form
      ref={form}
      onSubmit={submit}
      noValidate
      inert={pending}
      className="grid gap-3"
    >
      <div>
        <ActionButton
          icon="copy"
          type="button"
          variant="outline"
          onClick={prefill}
        >
          {costsLabels.fillStandardPrices}
        </ActionButton>
      </div>
      {filled && (
        <Alert>
          Standard prices use EU/NA transfer. Check other regions before saving.
        </Alert>
      )}
      {priceFields.map(([name, label, placeholder, hint]) => {
        const inputId = id + name;
        const error = invalid.includes(name);
        return (
          <FormField
            key={name}
            label={label}
            htmlFor={inputId}
            help={hint}
            error={
              error ? "Enter a price in dollars, for example 0.02." : undefined
            }
          >
            <Input
              id={inputId}
              name={name}
              autoComplete="off"
              inputMode="decimal"
              placeholder={placeholder}
              aria-invalid={error || undefined}
              aria-describedby={
                inputId + "-help" + (error ? " " + inputId + "-error" : "")
              }
              defaultValue={
                replacing
                  ? dollars(
                      name === "ramBlockHour"
                        ? ramBlockToGbHour(replacing[name])
                        : replacing[name],
                    )
                  : undefined
              }
            />
          </FormField>
        );
      })}
      <FormField
        label="Apply from"
        htmlFor={id + "start"}
        help="Reprices usage from the selected start until the next price change and preserves earlier prices in history."
      >
        <NativeSelect
          id={id + "start"}
          name="start"
          defaultValue={
            replacing ? "keep" : hasExistingCards ? "hour" : "month"
          }
          aria-describedby={id + "start-help"}
        >
          {replacing && (
            <option value="keep">
              Keep existing start ({dateTime.format(replacing.effectiveFrom)})
            </option>
          )}
          <option value="month">
            Start of {utcMonthYear.format(periodStart)} (UTC)
          </option>
          <option value="hour">Current hour</option>
        </NativeSelect>
      </FormField>
      <div className="flex flex-wrap justify-end gap-2">
        <ActionButton
          variant="outline"
          type="button"
          icon="close"
          onClick={cancel}
        >
          Cancel
        </ActionButton>
        <ActionButton
          variant="default"
          type="submit"
          icon="save"
          disabled={pending}
        >
          {replacing ? costsLabels.changePrices : costsLabels.addPrices}
        </ActionButton>
      </div>
    </form>
  );
}

type Action = { mode: "add" } | { mode: "change" | "remove"; card: Price };
const priceColumns = [
  {
    id: "cpu",
    header: "CPU · USD/core-hour",
    align: "right",
    cell: (card: Price) => formatMicrodollarsPrecise(card.cpuCoreHour),
  },
  {
    id: "memory",
    header: "Memory · USD/GB-hour",
    align: "right",
    cell: memory,
  },
  {
    id: "transfer",
    header: "Transfer · USD/GB",
    align: "right",
    cell: (card: Price) => formatMicrodollarsPrecise(card.egressGb),
  },
] as const;

function priceStatus(r: Price, latest: Price | undefined, now: number) {
  return r.effectiveFrom === latest?.effectiveFrom ? (
    <StatusBadge tone="good">Active</StatusBadge>
  ) : r.effectiveFrom > now ? (
    <StatusBadge tone="attention">Upcoming</StatusBadge>
  ) : (
    <StatusBadge tone="inactive">Earlier</StatusBadge>
  );
}

function priceActions(
  card: Price,
  disabled: boolean,
  edit: (action: Action) => void,
) {
  return (
    <div className="flex flex-wrap gap-2">
      <ActionButton
        type="button"
        variant="outline"
        icon="edit"
        disabled={disabled}
        onClick={() => edit({ mode: "change", card })}
      >
        Change
      </ActionButton>
      <ActionButton
        type="button"
        variant="destructive"
        icon="delete"
        disabled={disabled}
        onClick={() => edit({ mode: "remove", card })}
      >
        Remove
      </ActionButton>
    </div>
  );
}

function archivedStatus(status: string) {
  return (
    <StatusBadge tone="inactive">
      {status === "replaced" ? "Changed" : "Removed"}
    </StatusBadge>
  );
}

interface PriceAccess {
  session: EditorSession;
  onPricesSaved?: (() => void) | undefined;
}

export function PriceSettings({
  data,
  session,
  reload,
  onPricesSaved,
  stale = false,
  updatedAt,
}: PriceAccess & {
  stale?: boolean;
  updatedAt?: number;
  data: Pricing;
  reload: () => Promise<unknown>;
}) {
  const standard = data.defaultRateCard ?? bunnyDefaultRateCardFallback;
  const regional = standard.regionalEgress;
  const [mountedAt] = useState(Date.now);
  const now = updatedAt ?? mountedAt;
  const latest = activeRateCard(data.rateCards, now);
  const editable =
    session.capabilities.installation.includes("edit-budget-policy");
  const [action, setAction] = useState<Action>();
  const [message, setMessage] = useState<{ text: string; ok: boolean }>();
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  function edit(next?: Action) {
    if (busy.current || stale) return;
    setAction(next);
    setMessage(undefined);
  }
  async function write(body: object) {
    if (!action || busy.current || stale || !editable || !active.current)
      return;
    busy.current = true;
    setPending(true);
    setMessage(undefined);
    const retire = action.mode === "remove";
    try {
      const result = await send(
        retire ? "/v1/rate-card/retire" : "/v1/rate-card",
        session,
        retire ? "POST" : "PUT",
        body,
      ).catch(() => null);
      // Costs may have started a read while this write was in flight.
      if (result?.ok) onPricesSaved?.();
      if (!active.current) return;
      if (!result?.ok) {
        const text =
          result?.status === 409
            ? "Prices changed or overlap. Reload and review the start time."
            : result
              ? await failure(result)
              : "Couldn’t confirm the change. Refresh to verify.";
        if (active.current) setMessage({ text, ok: false });
        return;
      }
      setAction(undefined);
      if (!onPricesSaved)
        queries.removeQueries({ queryKey: ["manager-usage"] });
      await reload();
      if (active.current)
        setMessage({
          ok: true,
          text: retire
            ? "Custom prices removed."
            : action.mode === "add"
              ? "Custom Bunny prices saved."
              : "Custom Bunny prices updated.",
        });
    } finally {
      busy.current = false;
      if (active.current) setPending(false);
    }
  }
  const history = data.rateCardHistory ?? [];
  return (
    <FormSection
      title={costsLabels.bunnyPrices}
      help="Bunny’s standard prices cover periods without custom prices."
      headerAction={
        editable &&
        !action && (
          <ActionButton
            icon="plus"
            variant="default"
            disabled={pending || stale}
            onClick={() => edit({ mode: "add" })}
          >
            {costsLabels.addPrices}
          </ActionButton>
        )
      }
    >
      {message && (
        <Alert tone={message.ok ? "good" : "critical"}>{message.text}</Alert>
      )}
      {action &&
        editable &&
        (action.mode === "remove" ? (
          <Alert
            tone="attention"
            actions={
              <>
                <ActionButton
                  type="button"
                  variant="outline"
                  icon="close"
                  disabled={pending || stale}
                  onClick={() => edit()}
                >
                  Cancel
                </ActionButton>
                <ActionButton
                  type="button"
                  variant="destructive"
                  icon="delete"
                  disabled={pending || stale}
                  onClick={() =>
                    void write({ effectiveFrom: action.card.effectiveFrom })
                  }
                >
                  Confirm remove
                </ActionButton>
              </>
            }
          >
            Remove prices from {dateTime.format(action.card.effectiveFrom)}?
            Earlier or standard prices apply and history stays.
          </Alert>
        ) : (
          <RateCardForm
            periodStart={data.period.start}
            hasExistingCards={!!data.rateCards.length}
            defaultCard={standard}
            replacing={action.mode === "change" ? action.card : undefined}
            pending={pending || stale}
            save={(body) => void write(body)}
            cancel={() => edit()}
          />
        ))}
      <DataTable
        caption="Custom prices"
        rows={data.rateCards}
        rowKey={(r) => String(r.effectiveFrom)}
        empty={{ message: "No custom prices. Bunny standard prices apply." }}
        columns={[
          {
            id: "from",
            header: "Effective from",
            cell: (r) => dateTime.format(r.effectiveFrom),
          },
          ...priceColumns,
          {
            id: "status",
            header: "Status",
            cell: (r) => priceStatus(r, latest, now),
          },
          ...(editable
            ? [
                {
                  id: "actions",
                  header: "Actions",
                  cell: (card: Price) =>
                    priceActions(card, pending || stale || !!action, edit),
                },
              ]
            : []),
        ]}
      />
      <Disclosure
        keepMounted
        label={"Bunny standard prices · " + (latest ? "Fallback" : "Active")}
      >
        <DetailList
          items={[
            {
              label: "CPU per core-hour",
              value: formatMicrodollarsPrecise(standard.cpuCoreHour),
            },
            {
              label: "Memory per GB-hour",
              value: formatMicrodollarsPrecise(
                ramBlockToGbHour(standard.ramBlockHour),
              ),
            },
            ...Object.entries(regional ?? {}).map(([region, cost]) => ({
              label: region + " per GB",
              value: formatMicrodollarsPrecise(cost),
            })),
            {
              label: "Other regions per GB",
              value: formatMicrodollarsPrecise(
                standard.unknownRegionEgressGb ?? standard.egressGb,
              ),
            },
            {
              label: "Source",
              value: (
                <a href={standard.source} target="_blank" rel="noreferrer">
                  Verified {standard.updatedAt}
                </a>
              ),
            },
          ]}
        />
      </Disclosure>
      {!!history.length && (
        <TechnicalDetails
          keepMounted
          label={"Previous custom prices (" + history.length + ")"}
        >
          <DataTable
            rows={history}
            caption="Previous custom prices"
            rowKey={(r) => String(r.id)}
            columns={[
              {
                id: "from",
                header: "Effective from",
                cell: (r) => dateTime.format(r.effectiveFrom),
              },
              ...priceColumns,
              {
                id: "status",
                header: "Status",
                cell: (r) => archivedStatus(r.status),
              },
              {
                id: "retired",
                header: "Archived",
                cell: (r) => dateTime.format(r.retiredAt),
              },
            ]}
          />
        </TechnicalDetails>
      )}
    </FormSection>
  );
}

export default function BunnyPrices({ session, onPricesSaved }: PriceAccess) {
  const query = useQuery(
    {
      queryKey: ["settings", "prices"],
      queryFn: ({ signal }) => fetchJson<Pricing>("/v1/usage", signal),
      gcTime: 0,
      refetchOnWindowFocus: false,
    },
    queries,
  );
  return (
    <>
      {query.isError && (
        <UnavailableState
          message="Couldn’t refresh prices."
          actionLabel="Retry"
          onAction={() => void query.refetch()}
        />
      )}
      {query.data ? (
        <PriceSettings
          data={query.data}
          session={session}
          onPricesSaved={onPricesSaved}
          stale={query.isError}
          updatedAt={query.dataUpdatedAt}
          reload={() => query.refetch()}
        />
      ) : (
        !query.isError && <EmptyState message="Loading prices…" />
      )}
    </>
  );
}

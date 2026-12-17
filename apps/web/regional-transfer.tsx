import { lazy, Suspense } from "react";
import { costsLabels, savingsLabels } from "./dashboard-labels.ts";
import { formatMicrodollars, regionalEgress } from "./usage-model.ts";
import {
  LOW_TRANSFER_THRESHOLD_GB,
  formatTransferGb,
  type FormattedTransferCost,
  type RegionalTransferComparison,
} from "./savings-model.ts";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  type DataTableColumn,
  EmptyState,
  InfoTip,
  StatusBadge,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  UnavailableState,
} from "./ui/index.ts";

const LazyRegionalTransferDonut = lazy(() =>
  import("./analytics-chart.tsx")
    .then(({ RegionalTransferDonut }) => ({ default: RegionalTransferDonut }))
    .catch(() => ({
      default: () => (
        <UnavailableState
          message="Chart failed to load."
          actionLabel="Reload"
          onAction={() => location.reload()}
        />
      ),
    })),
);

function TransferAmount({
  cost,
  difference = false,
}: {
  cost: FormattedTransferCost;
  difference?: boolean;
}) {
  if (cost.text === cost.exact) return cost.text;
  const detail =
    (difference ? "Exact difference" : "Exact") + ": " + cost.exact;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          type="button"
          aria-label={cost.text + " (" + detail + ")"}
        >
          <span className="cursor-help underline decoration-dotted">
            {cost.text}
          </span>
        </TooltipTrigger>
        <TooltipContent>{detail}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

const trafficColumns: DataTableColumn<
  RegionalTransferComparison["trafficSlices"][number]
>[] = [
  {
    id: "zone",
    header: "Pricing region",
    cell: (r) => (
      <span className="inline-flex items-center gap-2">
        <span
          aria-hidden="true"
          className="size-2 shrink-0 rounded-full"
          style={{
            backgroundColor:
              "var(--analytics-series-" + (r.seriesIndex + 1) + ")",
          }}
        />
        {r.zone}
      </span>
    ),
  },
  {
    id: "regions",
    header: "Regions",
    cell: (r) => r.regions.join(", ") || "Other",
  },
  {
    id: "volume",
    header: "Sent",
    align: "right",
    cell: (r) => r.formattedVolume,
  },
  {
    id: "share",
    header: "Share",
    align: "right",
    cell: (r) => r.shareLabel,
  },
];

function priceColumns(
  c: RegionalTransferComparison,
): DataTableColumn<RegionalTransferComparison["rateComparisons"][number]>[] {
  return [
    { id: "zone", header: "Pricing region", cell: (r) => r.label },
    {
      id: "rate",
      header: "Price per GB",
      align: "right",
      cell: (r) => r.formattedRate,
    },
    {
      id: "delta",
      header: c.baselineKind === "saved" ? "vs. custom" : "vs. lowest",
      align: "right",
      cell: (r) => r.diffPerGbLabel,
    },
    {
      id: "cost",
      header: "Estimated cost",
      align: "right",
      cell: (r) => <TransferAmount cost={r.estimatedCost} />,
    },
    {
      id: "change",
      header: "Difference",
      align: "right",
      cell: (r) =>
        r.diffCostToDate ? (
          <TransferAmount cost={r.diffCostToDate} difference />
        ) : (
          "Baseline"
        ),
    },
    {
      id: "status",
      header: "Status",
      cell: (r) =>
        r.isCurrentRate ? (
          <StatusBadge tone="good">Custom price</StatusBadge>
        ) : null,
    },
  ];
}

export function RegionalTransferCard({
  comparison: c,
}: {
  comparison: RegionalTransferComparison;
}) {
  const saved = c.savedRateMicrodollarsPerGb;
  const reference =
    saved === null
      ? "Bunny regional prices"
      : "Custom price " + formatMicrodollars(saved) + "/GB";
  return (
    <Card data-state={c.state}>
      <CardHeader>
        <CardTitle>
          {savingsLabels.dataSentByRegionTitle}{" "}
          <InfoTip text={costsLabels.dataSentOutTooltip} />
        </CardTitle>
        <a
          href={regionalEgress.source}
          target="_blank"
          rel="noopener noreferrer"
        >
          Bunny prices · checked {regionalEgress.checked}
        </a>
      </CardHeader>
      <CardContent>
        {c.state !== "active" ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone="inactive">{c.formattedTotal}</StatusBadge>
              {c.state === "low" && c.currentEstimatedCost && (
                <TransferAmount cost={c.currentEstimatedCost} />
              )}
              <StatusBadge tone="inactive">{reference}</StatusBadge>
            </div>
            <EmptyState
              message={
                c.state === "empty"
                  ? "No data sent out this month."
                  : "Traffic under " +
                    formatTransferGb(LOW_TRANSFER_THRESHOLD_GB) +
                    " for price comparison."
              }
            />
          </>
        ) : (
          <>
            <div className="grid min-w-0 items-center gap-4 lg:grid-cols-[14rem_minmax(0,1fr)]">
              <Suspense
                fallback={
                  <EmptyState message={"Loading chart · " + c.formattedTotal} />
                }
              >
                <LazyRegionalTransferDonut
                  slices={c.trafficSlices}
                  totalLabel={c.formattedTotal}
                />
              </Suspense>
              <DataTable
                caption="Data sent out by region"
                rows={c.trafficSlices}
                rowKey={(r) => r.zone}
                columns={trafficColumns}
              />
            </div>
            <CardHeader>
              <CardTitle>
                Price comparison by region{" "}
                <InfoTip text="Estimates assume billable traffic and exclude separate CDN charges." />
              </CardTitle>
              <StatusBadge tone="inactive">
                {c.baselineKind === "saved"
                  ? reference
                  : "Lowest price " +
                    formatMicrodollars(c.baselineRateMicrodollarsPerGb) +
                    "/GB"}
              </StatusBadge>
            </CardHeader>
            <DataTable
              rows={c.rateComparisons}
              rowKey={(r) => r.id}
              caption="Regional data price comparison"
              columns={priceColumns(c)}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

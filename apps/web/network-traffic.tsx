import type { ReactNode } from "react";
import { bunnyRegionalEgress } from "../../packages/control/budget/bunny-rates.ts";
import { trafficLabels } from "./dashboard-labels.ts";
import { formatTransferGb } from "./format.ts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  InfoTip,
  MissingDash,
  UnavailableState,
} from "./ui/index.ts";

interface TrafficRow {
  id: "outbound" | "inbound";
  direction: string;
  billable: ReactNode;
  nonBillable: ReactNode;
  total: ReactNode;
}

function withTip(text: string, tip: string) {
  return (
    <span className="inline-flex items-center gap-1">
      {text}
      <InfoTip text={tip} />
    </span>
  );
}

/**
 * Network traffic split by direction and billing. Bunny measures only data
 * runners send out (`outboundBytes`, in decimal GB), and bills all of it
 * because runner apps have no CDN endpoint. It neither reports nor bills data
 * received, so inbound volume stays unavailable rather than estimated.
 */
export function trafficRows(
  outboundGb: number | null | undefined,
  failed = false,
  partial = false,
): TrafficRow[] {
  const outbound = failed ? (
    <MissingDash reason={trafficLabels.failed} />
  ) : outboundGb === undefined ? (
    <MissingDash reason={trafficLabels.loading} />
  ) : outboundGb === null ? (
    <MissingDash reason={trafficLabels.noReadings} />
  ) : partial ? (
    withTip(
      `${formatTransferGb(outboundGb)} ${trafficLabels.partial}`,
      trafficLabels.partialTooltip,
    )
  ) : (
    formatTransferGb(outboundGb)
  );
  const notReported = <MissingDash reason={trafficLabels.inboundNotReported} />;
  return [
    {
      id: "outbound",
      direction: trafficLabels.outbound,
      billable: outbound,
      nonBillable:
        failed || outboundGb == null
          ? outbound
          : withTip(
              formatTransferGb(0),
              trafficLabels.outboundNonBillableTooltip,
            ),
      total: outbound,
    },
    {
      id: "inbound",
      direction: trafficLabels.inbound,
      billable: withTip(
        formatTransferGb(0),
        trafficLabels.inboundBillableTooltip,
      ),
      nonBillable: notReported,
      total: notReported,
    },
  ];
}

export function NetworkTrafficCard({
  outboundGb,
  failed,
  partial,
  period,
}: {
  /** Data sent out in the period in decimal GB; null without readings, undefined while loading. */
  outboundGb: number | null | undefined;
  /** True when the traffic readings failed to load. */
  failed?: boolean | undefined;
  /** True when some buckets in the period had no reading, so the total may be low. */
  partial?: boolean | undefined;
  /** Short period label, such as "24 h". */
  period?: string | undefined;
}) {
  return (
    <Card aria-label={trafficLabels.title}>
      <CardHeader>
        <CardTitle>
          {period ? `${trafficLabels.title} (${period})` : trafficLabels.title}{" "}
          <InfoTip text={trafficLabels.titleTooltip} />
        </CardTitle>
      </CardHeader>
      <CardContent>
        <DataTable
          caption={trafficLabels.caption}
          rows={trafficRows(outboundGb, failed, partial)}
          rowKey={(row) => row.id}
          columns={[
            {
              id: "direction",
              header: trafficLabels.direction,
              cell: (row) => row.direction,
            },
            {
              id: "billable",
              header: trafficLabels.billable,
              align: "right",
              cell: (row) => row.billable,
            },
            {
              id: "non-billable",
              header: trafficLabels.nonBillable,
              align: "right",
              cell: (row) => row.nonBillable,
            },
            {
              id: "total",
              header: trafficLabels.total,
              align: "right",
              cell: (row) => row.total,
            },
          ]}
        />
        <UnavailableState
          message={trafficLabels.inboundUnavailable}
          reason={trafficLabels.inboundUnavailableReason}
          action={
            <Button variant="outline" asChild>
              <a
                href={bunnyRegionalEgress.source}
                target="_blank"
                rel="noopener noreferrer"
              >
                {trafficLabels.pricingLink}
              </a>
            </Button>
          }
        />
      </CardContent>
    </Card>
  );
}

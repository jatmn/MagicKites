import type { ReactNode } from "react";
import { Disclosure } from "./disclosure.tsx";

export interface TechnicalDetailItem {
  readonly label: string;
  readonly value: ReactNode;
}

export interface TechnicalDetailsProps {
  /** Disclosure label; defaults to "Technical details". */
  label?: string | undefined;
  /** Structured key/value pairs (IDs, digests, raw timestamps, provider codes). */
  items?: readonly TechnicalDetailItem[] | undefined;
  /** Optional raw content rendered inside the disclosure. */
  children?: ReactNode | undefined;
  /** Preserve form values and include collapsed fields in FormData. */
  keepMounted?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  className?: string | undefined;
}

/** Shared label/value list for technical details in a disclosure or sheet. */
export function DetailList({
  items,
}: {
  items: readonly TechnicalDetailItem[];
}) {
  return (
    <dl
      data-slot="detail-list"
      className="m-0 grid gap-1.5 text-[length:var(--text-xs)] sm:grid-cols-[minmax(8rem,auto)_minmax(0,1fr)] sm:gap-x-4"
    >
      {items.map((item) => (
        <div key={item.label} className="contents">
          <dt className="font-semibold text-[var(--muted)]">{item.label}</dt>
          <dd className="m-0 font-mono break-all text-[var(--ink)] tabular-nums">
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Shared collapsed disclosure for raw IDs, digests, timestamps, and provider
 * codes (KISS rule #8), rendered with the shared `Disclosure` style.
 */
export function TechnicalDetails({
  label = "Technical details",
  items,
  children,
  ...props
}: TechnicalDetailsProps) {
  if ((!items || items.length === 0) && !children) return null;

  return (
    <Disclosure data-slot="technical-details" label={label} {...props}>
      {items && items.length > 0 && <DetailList items={items} />}
      {children}
    </Disclosure>
  );
}

import type { ComponentProps, ReactNode } from "react";
import { cn } from "./cn.ts";
import { EmptyState, type EmptyStateProps } from "./empty-state.tsx";

// Adapted from shadcn/ui table (MIT).
// https://ui.shadcn.com/docs/components/radix/table
export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <div
      data-slot="table-container"
      className="relative w-full min-w-0 overflow-x-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--paper)]"
    >
      <table
        data-slot="table"
        className={cn(
          "w-full border-collapse text-left text-[length:var(--text-sm)] text-[var(--ink)]",
          className,
        )}
        {...props}
      />
    </div>
  );
}

export function TableHeader({ className, ...props }: ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn(
        "border-b border-[var(--border)] bg-[var(--surface)] text-[length:var(--text-xs)] font-semibold text-[var(--muted)]",
        className,
      )}
      {...props}
    />
  );
}

export function TableBody({ className, ...props }: ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("divide-y divide-[var(--border)]", className)}
      {...props}
    />
  );
}

export function TableFooter({ className, ...props }: ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t border-[var(--border)] bg-[var(--surface)] font-semibold",
        className,
      )}
      {...props}
    />
  );
}

export function TableRow({
  variant = "default",
  className,
  ...props
}: ComponentProps<"tr"> & {
  /** `group` shades a parent row above its indented child rows. */
  variant?: "default" | "group" | undefined;
}) {
  return (
    <tr
      data-slot="table-row"
      data-variant={variant === "group" ? "group" : undefined}
      className={cn(
        "transition-colors focus-within:bg-[var(--surface)] hover:bg-[var(--surface)]",
        variant === "group" && "bg-[var(--surface)] font-semibold",
        className,
      )}
      {...props}
    />
  );
}

export function TableHead({
  align = "left",
  className,
  ...props
}: ComponentProps<"th"> & { align?: "left" | "right" | undefined }) {
  return (
    <th
      data-slot="table-head"
      scope="col"
      className={cn(
        "px-3 py-1.5 text-[length:var(--text-xs)] font-semibold whitespace-nowrap text-[var(--muted)]",
        // Sort buttons read as header text; help tips keep their own look.
        "aria-[sort=ascending]:[&_button]:after:content-['_↑'] aria-[sort=descending]:[&_button]:after:content-['_↓'] [&_button:not([data-slot=tooltip-trigger])]:cursor-pointer [&_button:not([data-slot=tooltip-trigger])]:border-0 [&_button:not([data-slot=tooltip-trigger])]:bg-transparent [&_button:not([data-slot=tooltip-trigger])]:text-inherit [&_button:not([data-slot=tooltip-trigger])]:hover:underline",
        align === "right" ? "text-right" : "text-left",
        className,
      )}
      {...props}
    />
  );
}

export function TableCell({
  align = "left",
  className,
  ...props
}: ComponentProps<"td"> & { align?: "left" | "right" | undefined }) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "px-3 py-1.5 align-middle wrap-break-word tabular-nums [&_small]:mt-0.5 [&_small]:block [&_small]:text-[length:var(--text-xs)] [&_small]:wrap-anywhere [&_small]:text-[var(--muted)]",
        align === "right" ? "text-right tabular-nums" : "text-left",
        className,
      )}
      {...props}
    />
  );
}

export function TableCaption({
  className,
  ...props
}: ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn(
        "px-3 py-2 text-left text-[length:var(--text-xs)] text-[var(--muted)]",
        className,
      )}
      {...props}
    />
  );
}

export interface DataTableColumn<T> {
  readonly id: string;
  readonly header: ReactNode;
  readonly align?: "left" | "right" | undefined;
  readonly cell: (row: T) => ReactNode;
  readonly headerClassName?: string | undefined;
  readonly cellClassName?: string | undefined;
}

export interface DataTableProps<T> {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  caption?: string | undefined;
  /** Shown once when rows is empty. */
  empty?: EmptyStateProps | undefined;
  /** Optional single-line note explaining missing values once per table. */
  unavailableNote?: EmptyStateProps | undefined;
  /** Optional fine print under the table, such as a source note with a link. */
  footnote?: ReactNode | undefined;
  className?: string | undefined;
}

/**
 * Shared compact data table with left-aligned labels, right-aligned numbers,
 * single-value cells, and one empty/unavailable state per table.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  caption,
  empty,
  unavailableNote,
  footnote,
  className,
}: DataTableProps<T>) {
  if (rows.length === 0 && empty) {
    return <EmptyState {...empty} className={className} />;
  }

  return (
    <div data-slot="data-table" className={cn("grid min-w-0 gap-2", className)}>
      {unavailableNote && <EmptyState {...unavailableNote} />}
      <Table>
        {caption && <TableCaption className="sr-only">{caption}</TableCaption>}
        <TableHeader>
          <TableRow>
            {columns.map((col) => (
              <TableHead
                key={col.id}
                align={col.align}
                className={col.headerClassName}
              >
                {col.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={rowKey(row)}>
              {columns.map((col) => (
                <TableCell
                  key={col.id}
                  align={col.align}
                  className={col.cellClassName}
                >
                  {col.cell(row)}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {footnote && (
        <p
          data-slot="data-table-footnote"
          className="text-[length:var(--text-xs)] text-[var(--muted)]"
        >
          {footnote}
        </p>
      )}
    </div>
  );
}

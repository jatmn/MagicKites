import type { ReactNode } from "react";
import { Card } from "./card.tsx";
import { cn } from "./cn.ts";
import { InfoTip } from "./info-tip.tsx";
import { Label } from "./input.tsx";

export interface FormSectionProps {
  title: string;
  /** Optional one-sentence help tip attached to the section heading. */
  help?: string | undefined;
  /** Optional right-aligned header control or status badge. */
  headerAction?: ReactNode | undefined;
  /** Single primary save action (and optional secondary cancel) rendered in the section footer. */
  footer?: ReactNode | undefined;
  children: ReactNode;
  className?: string | undefined;
}

/**
 * Shared short form section with labelled fields, optional help tip, and one
 * footer action bar. No explanatory paragraphs below headings or fields.
 */
export function FormSection({
  title,
  help,
  headerAction,
  footer,
  children,
  className,
}: FormSectionProps) {
  return (
    <Card
      data-slot="form-section"
      className={cn(
        "grid min-w-0 gap-[var(--space-4)] border border-[var(--border)] p-[var(--panel-space)]",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-[length:var(--text-base)] font-semibold text-[var(--ink)]">
            {title}
          </h2>
          {help && <InfoTip text={help} />}
        </div>
        {headerAction}
      </div>
      <div className="grid min-w-0 gap-[var(--space-3)]">{children}</div>
      {footer && (
        <div
          data-slot="form-section-footer"
          className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] pt-[var(--space-3)]"
        >
          {footer}
        </div>
      )}
    </Card>
  );
}

export function FieldHelp({
  label,
  id,
  text,
}: {
  label: string;
  id?: string | undefined;
  text: string;
}) {
  return (
    <>
      <InfoTip label={label + " help"} text={text} />
      {id && (
        <span hidden id={id}>
          {text}
        </span>
      )}
    </>
  );
}

export interface FormFieldProps {
  label: string;
  htmlFor?: string | undefined;
  /** Optional one-sentence help tip on the field label. */
  help?: string | undefined;
  /** Optional inline validation error displayed directly beside the field. */
  error?: string | undefined;
  children: ReactNode;
  className?: string | undefined;
}

export function FormField({
  label,
  htmlFor,
  help,
  error,
  children,
  className,
}: FormFieldProps) {
  return (
    <div
      data-slot="form-field"
      className={cn("grid min-w-0 gap-1.5", className)}
    >
      <div className="flex items-center gap-1.5">
        <Label htmlFor={htmlFor}>{label}</Label>
        {help && (
          <FieldHelp
            label={label}
            id={htmlFor ? `${htmlFor}-help` : undefined}
            text={help}
          />
        )}
      </div>
      {children}
      {error && (
        <span
          id={htmlFor ? `${htmlFor}-error` : undefined}
          role="alert"
          className="text-[length:var(--text-xs)] font-medium text-[var(--error)]"
        >
          {error}
        </span>
      )}
    </div>
  );
}

export const formGridClasses =
  "grid min-w-0 items-start gap-3 min-[34rem]:grid-cols-2";
export const fieldsetClasses =
  "m-0 min-w-0 space-y-2.5 rounded-[var(--radius)] border border-[var(--border)] px-3.5 pt-2.5 pb-3.5 [&>legend]:px-1.5 [&>legend]:font-semibold";
export const advancedClasses =
  "min-w-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 [&>summary]:cursor-pointer [&>summary]:text-[length:var(--text-sm)] [&>summary]:font-semibold [&>summary+*]:mt-2.5";
export const fieldClasses =
  "grid min-w-0 gap-1 text-[length:var(--text-sm)] text-[var(--muted)]";
export const fieldErrorClasses =
  "text-[length:var(--text-xs)] text-[var(--error)]";
export const priceListClasses =
  "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-x-4 gap-y-2 wrap-anywhere [&_dt]:text-[length:var(--text-xs)] [&_dt]:text-[var(--muted)] [&_dd]:font-semibold [&_dd]:tabular-nums";

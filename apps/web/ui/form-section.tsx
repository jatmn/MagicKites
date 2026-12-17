import { useState, type ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./tooltip.tsx";
import { Card } from "./card.tsx";
import { cn } from "./cn.ts";
import { Icon } from "../icons.tsx";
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
  const [open, setOpen] = useState(false);
  return (
    <>
      <TooltipProvider>
        <Tooltip open={open} onOpenChange={setOpen}>
          <TooltipTrigger
            type="button"
            className="analytics-help"
            aria-label={`${label} help`}
            title={open ? undefined : text}
            onClick={(event) => {
              // The Radix default closes on click. A tap must reveal the hint.
              event.preventDefault();
              setOpen(true);
            }}
          >
            <Icon name="info" />
          </TooltipTrigger>
          <TooltipContent>{text}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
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

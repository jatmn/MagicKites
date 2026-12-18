import { useState, type ReactNode } from "react";
import { Icon } from "../icons.tsx";
import {
  TooltipProvider,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "./tooltip.tsx";

interface InfoTipProps {
  text?: string | undefined;
  label?: string | undefined;
  children?: ReactNode;
}

export function InfoTip({ text, ...props }: InfoTipProps) {
  if (!text) return props.children ?? null;
  return <EnabledInfoTip text={text} {...props} />;
}

function EnabledInfoTip({
  text,
  label,
  children,
}: InfoTipProps & { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          type="button"
          className={
            children != null
              ? "cursor-help border-0 bg-transparent p-0 text-inherit underline decoration-dotted"
              : "relative z-[1] inline-flex size-[1.15rem] shrink-0 cursor-help items-center justify-center rounded-full border border-[var(--field-border)] bg-[var(--control)] p-0 text-[length:var(--text-xs)] leading-none font-bold text-[var(--ink)] hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] focus-visible:border-[var(--accent-border)] focus-visible:bg-[var(--accent-soft)] focus-visible:text-[var(--accent)]"
          }
          aria-label={label ?? text}
          title={open ? undefined : text}
          onClick={(event) => {
            // Radix closes on activation by default. Taps and Enter must also reveal help.
            event.preventDefault();
            setOpen(true);
          }}
        >
          {children ?? <Icon name="info" size={14} />}
        </TooltipTrigger>
        <TooltipContent>{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function MissingDash({ reason = "Not reported" }: { reason?: string }) {
  return (
    <span className="text-[var(--muted)]" title={reason} aria-label={reason}>
      —
    </span>
  );
}

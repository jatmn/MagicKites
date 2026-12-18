import * as DialogPrimitive from "@radix-ui/react-dialog";
import type { ComponentProps } from "react";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";

// Adapted from shadcn/ui dialog (MIT).
// https://ui.shadcn.com/docs/components/radix/dialog
export function Dialog(props: ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />;
}

export function DialogTrigger(
  props: ComponentProps<typeof DialogPrimitive.Trigger>,
) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

export function DialogPortal(
  props: ComponentProps<typeof DialogPrimitive.Portal>,
) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

export function DialogClose(
  props: ComponentProps<typeof DialogPrimitive.Close>,
) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

export function DialogOverlay({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-[var(--backdrop)] backdrop-blur-[1px]",
        className,
      )}
      {...props}
    />
  );
}

export function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean | undefined;
}) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "fixed inset-0 z-50 m-auto grid h-fit max-h-[85dvh] w-[min(34rem,calc(100vw-2rem))] min-w-0 grid-cols-1 gap-4 overflow-y-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--paper)] p-5 text-[var(--ink)] shadow-xl [--tile:var(--surface)] focus-visible:outline-2 focus-visible:outline-[var(--focus)]",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close-button"
            aria-label="Close"
            className="absolute top-3.5 right-3.5 inline-flex size-8 cursor-pointer items-center justify-center rounded-md border border-[var(--border)] bg-[var(--paper)] text-[var(--muted)] transition-colors hover:bg-[var(--surface)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)]"
          >
            <Icon name="close" size={16} />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

export function DialogHeader({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        "grid min-w-0 grid-cols-1 gap-1.5 pr-8 text-left wrap-anywhere",
        className,
      )}
      {...props}
    />
  );
}

export function DialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-wrap items-center justify-end gap-2", className)}
      {...props}
    />
  );
}

export function DialogTitle({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "m-0 text-[length:var(--text-lg)] font-semibold text-[var(--ink)]",
        className,
      )}
      {...props}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "m-0 text-[length:var(--text-sm)] text-[var(--muted)]",
        className,
      )}
      {...props}
    />
  );
}

// Shell dialogs use showModal() to share the native Escape and focus lifecycle.
export function NativeDialog({
  className,
  ...props
}: ComponentProps<"dialog">) {
  return (
    <dialog
      className={cn(
        "max-h-[86dvh] w-[calc(100vw-2rem)] rounded-[var(--radius)] border border-[var(--field-border)] bg-[var(--paper)] p-0 text-inherit shadow-[0_0.75rem_3rem_var(--dialog-shadow)] [--tile:var(--surface)] backdrop:bg-[var(--backdrop)]",
        className,
      )}
      {...props}
    />
  );
}

export function NativeDialogHeader(props: ComponentProps<"div">) {
  return (
    <div
      data-slot="native-dialog-header"
      className="sticky top-0 z-[1] flex items-center justify-between gap-4 border-b border-[var(--border)] bg-[var(--paper)] px-[var(--panel-space)] py-3.5 wrap-anywhere"
      {...props}
    />
  );
}

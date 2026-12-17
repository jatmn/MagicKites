import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";
import {
  dismissToast,
  getToastSnapshot,
  subscribeToasts,
  type ToastItem,
  type ToastTone,
} from "./toast-store.ts";

export {
  clearToasts,
  dismissToast,
  getToastSnapshot,
  showToast,
  toast,
  type ToastInput,
  type ToastItem,
  type ToastTone,
} from "./toast-store.ts";

const toastToneClasses: Record<ToastTone, string> = {
  info: "border-l-[var(--info)] bg-[var(--paper)] text-[var(--ink)]",
  good: "border-l-[var(--accent-border)] bg-[var(--paper)] text-[var(--ink)]",
  attention:
    "border-l-[var(--warn-border)] bg-[var(--paper)] text-[var(--ink)]",
  critical: "border-l-[var(--error)] bg-[var(--error-soft)] text-[var(--ink)]",
};

function ToastCard({
  item,
  onDismiss,
}: {
  item: ToastItem;
  onDismiss: (id: string) => void;
}) {
  const duration =
    item.durationMs ?? (item.tone === "critical" ? 10_000 : 6000);
  useEffect(() => {
    if (duration <= 0) return;
    const timer = setTimeout(() => onDismiss(item.id), duration);
    return () => clearTimeout(timer);
  }, [duration, item.id, onDismiss]);

  return (
    <li
      data-slot="toast"
      data-tone={item.tone}
      className={cn(
        "pointer-events-auto flex items-start justify-between gap-3 rounded-[var(--radius)] border border-l-4 border-[var(--border)] px-3.5 py-3 shadow-lg",
        toastToneClasses[item.tone],
      )}
    >
      <div
        role={item.tone === "critical" ? "alert" : "status"}
        aria-live={item.tone === "critical" ? "assertive" : "polite"}
        className="grid min-w-0 gap-0.5 wrap-anywhere"
      >
        <div className="text-[length:var(--text-sm)] font-semibold text-[var(--ink)]">
          {item.title}
        </div>
        {item.description && (
          <div className="text-[length:var(--text-sm)]">{item.description}</div>
        )}
      </div>
      <button
        type="button"
        aria-label="Dismiss notification"
        title="Dismiss notification"
        onClick={() => onDismiss(item.id)}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded border border-transparent text-[var(--muted)] transition-colors hover:border-[var(--border)] hover:bg-[var(--surface)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--focus)]"
      >
        <Icon name="close" size={14} />
      </button>
    </li>
  );
}

const openDialogSelector =
  'dialog[open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

export function shouldDismissToastOnEscape(
  event: Pick<KeyboardEvent, "key" | "defaultPrevented">,
  doc: Pick<Document, "querySelector"> | undefined = typeof document !==
  "undefined"
    ? document
    : undefined,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (doc?.querySelector(openDialogSelector)) return false;
  return true;
}

// A Radix dialog hides its siblings from assistive technology and dismisses
// on outside clicks. Native modals also make the rest of the document inert.
function subscribeDialogs(listener: () => void) {
  const observer = new MutationObserver(listener);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributeFilter: ["open", "data-state"],
  });
  return () => observer.disconnect();
}

export function activeToastDialog(
  doc: Pick<Document, "querySelector"> &
    Partial<Pick<Document, "activeElement">> = document,
) {
  return (
    doc.activeElement?.closest(openDialogSelector) ??
    doc.querySelector(openDialogSelector)
  );
}

function ToastPortal({ children }: { children: ReactNode }) {
  const dialog = useSyncExternalStore(
    subscribeDialogs,
    activeToastDialog,
    () => null,
  );
  return dialog ? createPortal(children, dialog) : children;
}

/**
 * Shared viewport-edge overlay notification region mounted once in
 * DashboardShell so save and action errors remain visible regardless of scroll
 * position, and render deterministically in SSR unit tests.
 */
export function Toaster({
  items,
  onDismiss = dismissToast,
  className,
}: {
  /** Optional explicit list (for deterministic rendering/tests); defaults to the shared store. */
  items?: readonly ToastItem[] | undefined;
  onDismiss?: ((id: string) => void) | undefined;
  className?: string | undefined;
}) {
  const subscribed = useSyncExternalStore(
    subscribeToasts,
    getToastSnapshot,
    getToastSnapshot,
  );
  const active = items ?? subscribed;

  useEffect(() => {
    if (active.length === 0 || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldDismissToastOnEscape(event, document)) return;
      const latest = active[active.length - 1];
      if (latest) onDismiss(latest.id);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, onDismiss]);

  const viewport = (
    <section
      aria-label="Notifications"
      data-slot="toast-viewport"
      className={cn(
        "pointer-events-none fixed right-4 bottom-4 z-[60] w-[min(26rem,calc(100vw-2rem))]",
        className,
      )}
    >
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {active.map((item) => (
          <ToastCard key={item.id} item={item} onDismiss={onDismiss} />
        ))}
      </ol>
    </section>
  );
  // Observe modal changes only while there are notifications to move.
  return active.length ? <ToastPortal>{viewport}</ToastPortal> : viewport;
}

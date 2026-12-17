import { useEffect, useSyncExternalStore } from "react";
import { Icon } from "../icons.tsx";
import { cn } from "./cn.ts";

export type ToastTone = "info" | "good" | "attention" | "critical";

export interface ToastItem {
  readonly id: string;
  readonly tone: ToastTone;
  readonly title: string;
  readonly description?: string | undefined;
  readonly durationMs?: number | undefined;
}

export interface ToastInput {
  tone?: ToastTone | undefined;
  title: string;
  description?: string | undefined;
  durationMs?: number | undefined;
}

const maxVisibleToasts = 5;
let nextToastSeq = 1;
let toastQueue: readonly ToastItem[] = [];
const toastListeners = new Set<() => void>();

function notifyToastListeners() {
  for (const listener of toastListeners) listener();
}

function subscribeToasts(listener: () => void) {
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

export function getToastSnapshot(): readonly ToastItem[] {
  return toastQueue;
}

/** Enqueue a viewport-edge overlay notification and return its stable ID. */
export function showToast(input: ToastInput): string {
  const id = `toast-${nextToastSeq++}`;
  const item: ToastItem = {
    id,
    tone: input.tone ?? "info",
    title: input.title,
    description: input.description,
    durationMs: input.durationMs,
  };
  let retained = [...toastQueue];
  while (retained.length >= maxVisibleToasts) {
    // Evict the oldest non-critical toast first so active critical errors stay visible.
    const evictIndex = retained.findIndex((entry) => entry.tone !== "critical");
    retained.splice(evictIndex >= 0 ? evictIndex : 0, 1);
  }
  toastQueue = [...retained, item];
  notifyToastListeners();
  return id;
}

export function dismissToast(id: string): void {
  const next = toastQueue.filter((item) => item.id !== id);
  if (next.length === toastQueue.length) return;
  toastQueue = next;
  notifyToastListeners();
}

export function clearToasts(): void {
  if (toastQueue.length === 0) return;
  toastQueue = [];
  notifyToastListeners();
}

export const toast = {
  show: showToast,
  dismiss: dismissToast,
  clear: clearToasts,
  info(title: string, description?: string) {
    return showToast({ tone: "info", title, description });
  },
  success(title: string, description?: string) {
    return showToast({ tone: "good", title, description });
  },
  warning(title: string, description?: string) {
    return showToast({ tone: "attention", title, description });
  },
  error(title: string, description?: string) {
    return showToast({
      tone: "critical",
      title,
      description,
      durationMs: 10_000,
    });
  },
};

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
        className="grid min-w-0 gap-0.5"
      >
        <div className="text-[length:var(--text-sm)] font-semibold text-[var(--ink)]">
          {item.title}
        </div>
        {item.description && (
          <div className="text-[length:var(--text-xs)] text-[var(--muted)]">
            {item.description}
          </div>
        )}
      </div>
      <button
        type="button"
        aria-label="Dismiss notification"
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

  return (
    <section
      aria-label="Notifications"
      data-slot="toast-viewport"
      className={cn(
        "pointer-events-none fixed right-4 bottom-4 z-50 w-[min(26rem,calc(100vw-2rem))]",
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
}

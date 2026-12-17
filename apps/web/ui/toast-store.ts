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

export function subscribeToasts(listener: () => void) {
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

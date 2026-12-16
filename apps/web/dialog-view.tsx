import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { IconButton } from "./ui/icon-button.tsx";

export interface DialogRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface DialogPointer {
  clientX: number;
  clientY: number;
  detail?: number;
  button?: number;
}

export interface DialogRoot {
  render(node: ReactNode): void;
  unmount(): void;
}

export interface OpenDialogOptions {
  createDialogRoot?: (dialog: HTMLDialogElement) => DialogRoot;
  sync?: (fn: () => void) => void;
}

const dismissBlockSelector =
  '[data-busy="true"], [data-dialog-dismiss]:disabled, .dialog-head button:disabled';
const dirtySelector = '[data-dirty="true"]';

function isPointOutsideRect(
  rect: DialogRect,
  clientX: number,
  clientY: number,
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  return (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  );
}

export function isBackdropClick(
  rect: DialogRect,
  pointer: DialogPointer,
): boolean {
  if (pointer.button !== undefined && pointer.button !== 0) return false;
  // Synthetic/keyboard clicks and native <select> popups can report (0, 0) or detail === 0.
  if (pointer.detail === 0 || (pointer.clientX === 0 && pointer.clientY === 0))
    return false;
  return isPointOutsideRect(rect, pointer.clientX, pointer.clientY);
}

export function isDialogDismissBlocked(
  dialog: Pick<HTMLDialogElement, "getAttribute" | "querySelector">,
): boolean {
  if (
    dialog.getAttribute("closedby") === "none" ||
    dialog.getAttribute("data-busy") === "true"
  )
    return true;
  return Boolean(dialog.querySelector?.(dismissBlockSelector));
}

export function isDialogDirty(
  dialog: Pick<HTMLDialogElement, "getAttribute" | "querySelector">,
): boolean {
  return (
    dialog.getAttribute("data-dirty") === "true" ||
    Boolean(dialog.querySelector?.(dirtySelector))
  );
}

function activeFocusable(dialog: HTMLDialogElement): HTMLElement | null {
  const doc =
    dialog.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const active = doc?.activeElement ?? null;
  if (
    !active ||
    active === dialog ||
    active === doc?.body ||
    active === doc?.documentElement
  )
    return null;
  if (dialog.contains?.(active)) return null;
  return typeof (active as HTMLElement).focus === "function"
    ? (active as HTMLElement)
    : null;
}

function restoreFocus(target: HTMLElement | null) {
  if (!target?.isConnected) return;
  try {
    target.focus();
  } catch {
    // Ignore focus errors if the previously focused element can no longer receive focus.
  }
}

export function DialogHeading({
  id,
  children,
  close,
  disabled,
  cancel,
}: {
  id: string;
  children: ReactNode;
  close: () => void;
  disabled?: boolean;
  cancel?: boolean;
}) {
  const dismissLabel = cancel ? "Cancel" : "Close";
  return (
    <div className="dialog-head">
      <h2 id={id}>{children}</h2>
      <IconButton
        icon="close"
        label={dismissLabel}
        tooltip={dismissLabel}
        size="card"
        data-dialog-dismiss=""
        onClick={close}
        disabled={disabled}
      />
    </div>
  );
}

export function openDialog(
  dialog: HTMLDialogElement,
  id: string,
  render: (active: () => boolean, dismiss: () => void) => ReactNode,
  onDismiss?: () => void,
  options?: OpenDialogOptions,
) {
  const createDialogRoot = options?.createDialogRoot ?? createRoot;
  const sync = options?.sync ?? flushSync;
  const root = createDialogRoot(dialog);
  let previousFocus = activeFocusable(dialog);
  let mounted = true;
  let suspended = false;
  let pointerDownInside = false;
  let formDirty = false;

  function removeListeners() {
    dialog.removeEventListener("cancel", onCancel);
    dialog.removeEventListener("close", onClose);
    dialog.removeEventListener("pointerdown", onPointerDown);
    dialog.removeEventListener("click", onClick);
    dialog.removeEventListener("input", onFormEdit);
    dialog.removeEventListener("change", onFormEdit);
    dialog.removeEventListener("reset", onFormReset);
  }

  function dismiss() {
    if (!mounted) return;
    const wasSuspended = suspended;
    mounted = false;
    suspended = false;
    removeListeners();
    if (dialog.open) dialog.close();
    root.unmount();
    onDismiss?.();
    if (!wasSuspended) restoreFocus(previousFocus);
    previousFocus = null;
  }

  function onCancel(event: Event) {
    if (suspended || isDialogDismissBlocked(dialog)) event.preventDefault();
  }

  function onClose() {
    // Native close events are queued. A route can suspend and reopen before delivery.
    if (!suspended && !dialog.open) dismiss();
  }

  function onPointerDown(event: PointerEvent) {
    if (suspended || !dialog.open) return;
    if (event.button !== undefined && event.button !== 0) {
      pointerDownInside = true;
      return;
    }
    pointerDownInside =
      event.target !== dialog ||
      !isPointOutsideRect(
        dialog.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      );
  }

  function onFormEdit(event: Event) {
    const tag = (
      event.target as { tagName?: string } | null
    )?.tagName?.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")
      formDirty = true;
  }

  function onFormReset() {
    formDirty = false;
  }

  function onClick(event: MouseEvent) {
    const startedInside = pointerDownInside;
    pointerDownInside = false;
    if (startedInside || suspended || !dialog.open || event.target !== dialog)
      return;
    if (!isBackdropClick(dialog.getBoundingClientRect(), event)) return;
    if (formDirty || isDialogDirty(dialog) || isDialogDismissBlocked(dialog))
      return;
    dismiss();
  }

  dialog.setAttribute("aria-labelledby", id);
  dialog.addEventListener("cancel", onCancel);
  dialog.addEventListener("close", onClose);
  dialog.addEventListener("pointerdown", onPointerDown);
  dialog.addEventListener("click", onClick);
  dialog.addEventListener("input", onFormEdit);
  dialog.addEventListener("change", onFormEdit);
  dialog.addEventListener("reset", onFormReset);
  try {
    sync(() =>
      root.render(render(() => mounted && (dialog.open || suspended), dismiss)),
    );
    dialog.showModal();
  } catch (error) {
    mounted = false;
    removeListeners();
    root.unmount();
    throw error;
  }

  return {
    dismiss,
    suspend() {
      if (!mounted) return;
      if (!dialog.open) {
        dismiss();
        return;
      }
      suspended = true;
      pointerDownInside = false;
      dialog.close();
    },
    resume() {
      if (!mounted) return;
      suspended = false;
      pointerDownInside = false;
      previousFocus = activeFocusable(dialog) ?? previousFocus;
      dialog.showModal();
    },
  };
}

type DialogControls = ReturnType<typeof openDialog>;
type RouteDialog = {
  scope: string;
  dialog: HTMLDialogElement;
  controls: DialogControls;
};

export function createRouteDialogs(placeholder: HTMLDialogElement) {
  const drafts = new Map<string, RouteDialog>();
  let visible: RouteDialog | undefined;

  function remove(entry: RouteDialog) {
    entry.dialog.replaceWith(placeholder);
    visible = undefined;
  }

  function suspendOutside(scope: string | undefined) {
    if (!visible || visible.scope === scope) return;
    const previous = visible;
    // Keep the editor mounted off the page so its form and request state survive.
    previous.controls.suspend();
    if (visible === previous) remove(previous);
  }

  function show(scope: string | undefined) {
    if (visible?.scope === scope) return;
    suspendOutside(scope);
    if (scope === undefined) return;
    const next = drafts.get(scope);
    if (!next) return;
    placeholder.replaceWith(next.dialog);
    visible = next;
    next.controls.resume();
  }

  return {
    suspendOutside,
    show,
    open(
      scope: string,
      mount: (
        dialog: HTMLDialogElement,
        onDismiss: () => void,
      ) => DialogControls,
    ) {
      show(scope);
      if (visible?.scope === scope) return;
      const dialog = placeholder.cloneNode(false) as HTMLDialogElement;
      placeholder.replaceWith(dialog);
      const controls = mount(dialog, () => {
        drafts.delete(scope);
        if (visible?.dialog === dialog) remove(visible);
      });
      visible = { scope, dialog, controls };
      drafts.set(scope, visible);
    },
    retain(scopes: ReadonlySet<string>) {
      for (const [scope, { controls }] of drafts) {
        if (!scopes.has(scope)) controls.dismiss();
      }
    },
    clear() {
      for (const { controls } of drafts.values()) controls.dismiss();
    },
  };
}

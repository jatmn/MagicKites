import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { Button } from "./ui/button.tsx";

export function DialogHeading({ id, children, close, disabled, cancel }: {
  id: string; children: ReactNode; close: () => void; disabled?: boolean; cancel?: boolean;
}) {
  return <div className="dialog-head">
    <h2 id={id}>{children}</h2>
    <Button onClick={close} disabled={disabled}>{cancel ? "Cancel" : "Close"}</Button>
  </div>;
}

export function openDialog(
  dialog: HTMLDialogElement,
  id: string,
  render: (active: () => boolean, dismiss: () => void) => ReactNode,
  onDismiss?: () => void,
) {
  const root = createRoot(dialog);
  let mounted = true;
  let suspended = false;

  function dismiss() {
    if (!mounted) return;
    mounted = false;
    dialog.removeEventListener("close", onClose);
    dialog.close();
    root.unmount();
    onDismiss?.();
  }

  function onClose() {
    // Native close events are queued. A route can suspend and reopen before delivery.
    if (!suspended && !dialog.open) dismiss();
  }

  dialog.setAttribute("aria-labelledby", id);
  dialog.addEventListener("close", onClose);
  flushSync(() => root.render(render(() => mounted && (dialog.open || suspended), dismiss)));
  dialog.showModal();

  return {
    dismiss,
    suspend() {
      if (!dialog.open) {
        dismiss();
        return;
      }
      suspended = true;
      dialog.close();
    },
    resume() {
      suspended = false;
      dialog.showModal();
    },
  };
}

type DialogControls = ReturnType<typeof openDialog>;
type RouteDialog = { scope: string; dialog: HTMLDialogElement; controls: DialogControls };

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
    open(scope: string, mount: (dialog: HTMLDialogElement, onDismiss: () => void) => DialogControls) {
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

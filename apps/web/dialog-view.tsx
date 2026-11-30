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

export function openDialog(dialog: HTMLDialogElement, id: string, render: (active: () => boolean) => ReactNode) {
  if (dialog.open) return;
  const root = createRoot(dialog);
  let mounted = true;
  dialog.setAttribute("aria-labelledby", id);
  dialog.addEventListener("close", () => {
    mounted = false;
    root.unmount();
  }, { once: true });
  flushSync(() => root.render(render(() => mounted && dialog.open)));
  dialog.showModal();
}

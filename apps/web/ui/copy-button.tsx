import { useState } from "react";
import { ActionButton } from "./icon-button.tsx";

/** Write text to the clipboard. Resolves false when the browser blocks it. */
export async function copyToClipboard(value: string): Promise<boolean> {
  const clipboard = globalThis.navigator?.clipboard;
  if (!clipboard) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

export interface CopyButtonProps {
  /** Text placed on the clipboard. */
  value: string;
  /** Accessible name, such as "Copy GitHub OAuth callback". */
  label: string;
}

/** Secondary button that copies a value and confirms with a "Copied" label. */
export function CopyButton({ value, label }: CopyButtonProps) {
  const [copied, setCopied] = useState<string | null>(null);
  const done = copied === value;
  return (
    <ActionButton
      icon={done ? "check" : "copy"}
      variant="outline"
      type="button"
      data-slot="copy-button"
      aria-label={done ? label + ": copied" : label}
      onClick={() =>
        void copyToClipboard(value).then((ok) => setCopied(ok ? value : null))
      }
    >
      {done ? "Copied" : "Copy"}
    </ActionButton>
  );
}

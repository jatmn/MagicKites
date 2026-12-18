import { useEffect, useState } from "react";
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

/** How long "Copied" or "Copy failed" stays before the button reads "Copy" again. */
export const copyResultMs = 2_000;

/** The button text and accessible name for the last copy result, or the idle state. */
export function copyButtonState(label: string, result: boolean | null) {
  if (result === true)
    return { text: "Copied", name: `${label}: copied`, icon: "check" } as const;
  if (result === false)
    return {
      text: "Copy failed",
      name: `Copy failed: ${label}. The browser blocked the clipboard, so select the text instead`,
      icon: "copy",
    } as const;
  return { text: "Copy", name: label, icon: "copy" } as const;
}

/** Secondary button that copies a value and briefly confirms the result, including a blocked clipboard. */
export function CopyButton({ value, label }: CopyButtonProps) {
  const [result, setResult] = useState<{ value: string; ok: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), copyResultMs);
    return () => clearTimeout(timer);
  }, [result]);
  const state = copyButtonState(
    label,
    result?.value === value ? result.ok : null,
  );
  return (
    <ActionButton
      icon={state.icon}
      variant="outline"
      type="button"
      data-slot="copy-button"
      aria-label={state.name}
      onClick={() =>
        void copyToClipboard(value).then((ok) => setResult({ value, ok }))
      }
    >
      {state.text}
    </ActionButton>
  );
}

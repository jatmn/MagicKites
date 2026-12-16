import { useEffect, useId, useRef, useState } from "react";
import { Icon, type IconName } from "../icons.tsx";
import { IconButton, type IconButtonSize } from "./icon-button.tsx";

export interface OverflowMenuItem {
  id: string;
  label: string;
  icon: IconName;
  tone?: "default" | "danger";
  disabled?: boolean;
  tooltip?: string;
  href?: string;
  onSelect?: () => void;
}

export function nextOverflowMenuIndex(
  currentIndex: number,
  count: number,
  direction: "first" | "last" | "next" | "prev",
): number {
  if (count <= 0) return -1;
  if (direction === "first") return 0;
  if (direction === "last") return count - 1;
  if (direction === "next") return (currentIndex + 1 + count) % count;
  return (currentIndex - 1 + count) % count;
}

export function attachOverflowMenuDismiss(
  doc: Pick<Document, "addEventListener" | "removeEventListener">,
  isInside: (target: EventTarget | null) => boolean,
  onClose: (restoreFocus: boolean) => void,
): () => void {
  const onPointerDown = (event: Event) => {
    if (isInside(event.target)) return;
    onClose(false);
  };
  const onKeyDown = (event: Event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      onClose(true);
    }
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("mousedown", onPointerDown, true);
  doc.addEventListener("keydown", onKeyDown, true);
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("mousedown", onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown, true);
  };
}

/**
 * Keyboard-accessible overflow (`⋯`) menu for secondary/rarely-used row or card actions (#179).
 * Opens via click or keyboard, supports Arrow/Home/End navigation, and closes on Escape or outside click.
 */
export function OverflowMenu({
  label,
  tooltip,
  items,
  size = "row",
  align = "end",
  defaultOpen = false,
}: {
  label: string;
  tooltip?: string;
  items: readonly OverflowMenuItem[];
  size?: IconButtonSize;
  align?: "start" | "end";
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    return attachOverflowMenuDismiss(
      document,
      (target) => Boolean(target && containerRef.current?.contains(target as Node)),
      (restoreFocus) => {
        setOpen(false);
        if (restoreFocus) triggerRef.current?.focus();
      },
    );
  }, [open]);

  if (items.length === 0) return null;

  function focusItem(direction: "first" | "last" | "next" | "prev") {
    const nodes = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled]):not([aria-disabled="true"])') ?? [],
    );
    const nextIndex = nextOverflowMenuIndex(nodes.indexOf(document.activeElement as HTMLElement), nodes.length, direction);
    if (nextIndex >= 0) nodes[nextIndex]!.focus();
  }

  return <div ref={containerRef} className="overflow-menu" data-open={open ? "true" : "false"}>
    <IconButton
      buttonRef={triggerRef}
      icon="more"
      label={label}
      tooltip={tooltip ?? label}
      size={size}
      hasPopup="menu"
      expanded={open}
      controls={menuId}
      onClick={() => setOpen((prev) => !prev)}
    />
    {open && <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label={label}
      className={`overflow-menu-popover overflow-menu-${align}`}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          focusItem("next");
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          focusItem("prev");
        } else if (event.key === "Home") {
          event.preventDefault();
          focusItem("first");
        } else if (event.key === "End") {
          event.preventDefault();
          focusItem("last");
        } else if (event.key === "Tab") {
          setOpen(false);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          triggerRef.current?.focus();
        }
      }}
    >
      {items.map((item) => {
        const itemClass = `overflow-menu-item${item.tone === "danger" ? " overflow-menu-item-danger" : ""}`;
        if (item.href && !item.disabled) {
          const isExternal = /^https?:\/\//i.test(item.href);
          return <a
            key={item.id}
            role="menuitem"
            className={itemClass}
            href={item.href}
            target={isExternal ? "_blank" : undefined}
            rel={isExternal ? "noopener noreferrer" : undefined}
            title={item.tooltip ?? item.label}
            onClick={() => setOpen(false)}
          >
            <Icon name={item.icon} size={15} />
            <span>{item.label}</span>
          </a>;
        }
        return <button
          key={item.id}
          type="button"
          role="menuitem"
          className={itemClass}
          disabled={item.disabled}
          title={item.tooltip ?? item.label}
          onClick={() => {
            if (item.disabled) return;
            setOpen(false);
            item.onSelect?.();
          }}
        >
          <Icon name={item.icon} size={15} />
          <span>{item.label}</span>
        </button>;
      })}
    </div>}
  </div>;
}

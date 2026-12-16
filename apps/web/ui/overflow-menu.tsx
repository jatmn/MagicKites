import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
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

export interface OverflowMenuRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface OverflowMenuPosition {
  top: number;
  left: number;
  placement: "bottom" | "top";
}

const menuGapPx = 4;
const viewportMarginPx = 8;
const estimatedMenuWidthPx = 200;
const estimatedItemHeightPx = 36;
const estimatedMenuPaddingPx = 12;

export function computeOverflowMenuPosition(
  triggerRect: OverflowMenuRect,
  viewport: { width: number; height: number },
  menuSize: { width: number; height: number },
  align: "start" | "end" = "end",
): OverflowMenuPosition {
  const rawLeft =
    align === "end" ? triggerRect.right - menuSize.width : triggerRect.left;
  const maxLeft = Math.max(
    viewportMarginPx,
    viewport.width - menuSize.width - viewportMarginPx,
  );
  const left = Math.round(
    Math.max(viewportMarginPx, Math.min(rawLeft, maxLeft)),
  );

  const belowTop = triggerRect.bottom + menuGapPx;
  const aboveTop = triggerRect.top - menuGapPx - menuSize.height;
  if (
    belowTop + menuSize.height > viewport.height - viewportMarginPx &&
    aboveTop >= viewportMarginPx
  ) {
    return { top: Math.round(aboveTop), left, placement: "top" };
  }
  const maxTop = Math.max(
    viewportMarginPx,
    viewport.height - menuSize.height - viewportMarginPx,
  );
  const top = Math.round(
    Math.max(viewportMarginPx, Math.min(belowTop, maxTop)),
  );
  return { top, left, placement: "bottom" };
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
  win?: Pick<Window, "addEventListener" | "removeEventListener">,
  isInsideMenu?: (target: EventTarget | null) => boolean,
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
  const onScroll = (event: Event) => {
    if (isInsideMenu?.(event.target)) return;
    onClose(false);
  };
  const onResize = () => {
    onClose(false);
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("mousedown", onPointerDown, true);
  doc.addEventListener("keydown", onKeyDown, true);
  win?.addEventListener("scroll", onScroll, true);
  win?.addEventListener("resize", onResize);
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("mousedown", onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    win?.removeEventListener("scroll", onScroll, true);
    win?.removeEventListener("resize", onResize);
  };
}

/**
 * Keyboard-accessible overflow (`⋯`) menu for secondary/rarely-used row or card actions (#179).
 * Renders its open menu via a `document.body` portal with `position: fixed` so scroll containers
 * like `.table-wrap` never clip menu items. Supports Arrow/Home/End navigation, Escape focus
 * return, outside-click dismissal, and closes cleanly on scroll or resize.
 */
export function OverflowMenu({
  label,
  tooltip,
  items,
  size = "row",
  align = "end",
  disabled = false,
  busy = false,
  defaultOpen = false,
}: {
  label: string;
  tooltip?: string;
  items: readonly OverflowMenuItem[];
  size?: IconButtonSize;
  align?: "start" | "end";
  disabled?: boolean;
  busy?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [position, setPosition] = useState<OverflowMenuPosition | null>(null);
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const effectiveOpen = open && !disabled && !busy;

  const measurePosition = (measuredMenu?: {
    width: number;
    height: number;
  }) => {
    if (typeof window === "undefined") return null;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const menuSize =
      measuredMenu && measuredMenu.width > 0 && measuredMenu.height > 0
        ? measuredMenu
        : {
            width: estimatedMenuWidthPx,
            height:
              items.length * estimatedItemHeightPx + estimatedMenuPaddingPx,
          };
    return computeOverflowMenuPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      menuSize,
      align,
    );
  };

  useEffect(() => {
    if (disabled || busy) setOpen(false);
  }, [disabled, busy]);

  // Refine fixed coordinates after the portaled menu mounts so auto-flip and clamping use actual dimensions.
  const useIsoLayoutEffect =
    typeof window !== "undefined" ? useLayoutEffect : useEffect;
  useIsoLayoutEffect(() => {
    if (!effectiveOpen) return;
    const menuRect = menuRef.current?.getBoundingClientRect();
    const next = measurePosition(
      menuRect ? { width: menuRect.width, height: menuRect.height } : undefined,
    );
    if (next) setPosition(next);
  }, [effectiveOpen, align, items.length]);

  useEffect(() => {
    if (!effectiveOpen || typeof document === "undefined") return;
    return attachOverflowMenuDismiss(
      document,
      (target) => {
        const node = target as Node | null;
        return Boolean(
          node &&
          (containerRef.current?.contains(node) ||
            menuRef.current?.contains(node)),
        );
      },
      (restoreFocus) => {
        setOpen(false);
        if (restoreFocus) triggerRef.current?.focus();
      },
      typeof window !== "undefined" ? window : undefined,
      (target) => Boolean(target && menuRef.current?.contains(target as Node)),
    );
  }, [effectiveOpen]);

  if (items.length === 0) return null;

  function focusItem(direction: "first" | "last" | "next" | "prev") {
    const nodes = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
      ) ?? [],
    );
    const nextIndex = nextOverflowMenuIndex(
      nodes.indexOf(document.activeElement as HTMLElement),
      nodes.length,
      direction,
    );
    if (nextIndex >= 0) nodes[nextIndex]!.focus();
  }

  const menuElement = effectiveOpen ? (
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label={label}
      data-placement={position?.placement ?? "bottom"}
      className={`overflow-menu-popover overflow-menu-${align}`}
      style={
        position
          ? {
              position: "fixed",
              top: `${position.top}px`,
              left: `${position.left}px`,
            }
          : { position: "fixed" }
      }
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
          return (
            <a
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
            </a>
          );
        }
        return (
          <button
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
          </button>
        );
      })}
    </div>
  ) : null;

  const canPortal = typeof document !== "undefined" && Boolean(document.body);

  return (
    <div
      ref={containerRef}
      className="overflow-menu"
      data-open={effectiveOpen ? "true" : "false"}
    >
      <IconButton
        buttonRef={triggerRef}
        icon="more"
        label={label}
        tooltip={tooltip ?? label}
        size={size}
        disabled={disabled || busy}
        busy={busy}
        hasPopup="menu"
        expanded={effectiveOpen}
        controls={menuId}
        onClick={() => {
          if (effectiveOpen) {
            setOpen(false);
          } else {
            setPosition(measurePosition());
            setOpen(true);
          }
        }}
      />
      {menuElement &&
        (canPortal ? createPortal(menuElement, document.body) : menuElement)}
    </div>
  );
}

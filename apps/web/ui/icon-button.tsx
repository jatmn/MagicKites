import type { ComponentProps, MouseEventHandler, ReactNode, Ref } from "react";
import { Icon, type IconName } from "../icons.tsx";
import { Button } from "./button.tsx";

export type IconButtonSize = "row" | "card" | "toolbar";
export type IconButtonTone = "default" | "primary" | "danger" | "ghost";

const iconPixelSize: Record<IconButtonSize, number> = {
  row: 15,
  card: 16,
  toolbar: 17,
};

export interface IconButtonProps {
  icon: IconName;
  /** Accessible name announced by screen readers (`aria-label`). */
  label: string;
  /** Hover tooltip (`title`). Defaults to `label` so every icon button always has a tooltip. */
  tooltip?: string | undefined;
  tone?: IconButtonTone | undefined;
  size?: IconButtonSize | undefined;
  disabled?: boolean | undefined;
  busy?: boolean | undefined;
  pressed?: boolean | undefined;
  expanded?: boolean | undefined;
  controls?: string | undefined;
  hasPopup?: ComponentProps<"button">["aria-haspopup"] | undefined;
  href?: string | undefined;
  external?: boolean | undefined;
  type?: "button" | "submit" | "reset" | undefined;
  id?: string | undefined;
  hidden?: boolean | undefined;
  autoFocus?: boolean | undefined;
  tabIndex?: number | undefined;
  className?: string | undefined;
  /** Optional compact numeric indicator (e.g., active filter count). */
  badge?: ReactNode | undefined;
  "data-dialog-dismiss"?: string | undefined;
  onClick?:
    MouseEventHandler<HTMLButtonElement | HTMLAnchorElement> | undefined;
  onMouseDown?:
    MouseEventHandler<HTMLButtonElement | HTMLAnchorElement> | undefined;
  buttonRef?: Ref<HTMLButtonElement> | undefined;
}

/** Compact accessible icon button (or icon link) with crisp inline SVG, aria-label, and tooltip. */
export function IconButton({
  icon,
  label,
  tooltip,
  tone = "default",
  size = "card",
  disabled = false,
  busy = false,
  pressed,
  expanded,
  controls,
  hasPopup,
  href,
  external,
  type = "button",
  id,
  hidden,
  autoFocus,
  tabIndex,
  className,
  badge,
  "data-dialog-dismiss": dialogDismiss,
  onClick,
  onMouseDown,
  buttonRef,
}: IconButtonProps) {
  const titleText = tooltip ?? label;
  const classes = [
    "icon-button",
    `icon-button-${size}`,
    tone === "danger"
      ? "icon-button-danger"
      : tone === "primary"
        ? "icon-button-primary"
        : tone === "ghost"
          ? "icon-button-ghost"
          : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const svg = <Icon name={icon} size={iconPixelSize[size]} />;

  if (href) {
    const isExternal = external ?? /^https?:\/\//i.test(href);
    return (
      <a
        id={id}
        hidden={hidden}
        className={classes}
        href={href}
        target={isExternal ? "_blank" : undefined}
        rel={isExternal ? "noopener noreferrer" : undefined}
        aria-label={label}
        title={titleText}
        data-icon-button=""
        data-icon-size={size}
        data-icon-tone={tone}
        onClick={onClick}
        onMouseDown={onMouseDown}
      >
        {svg}
        {badge !== undefined && badge !== null && (
          <span className="icon-button-badge" aria-hidden="true">
            {badge}
          </span>
        )}
      </a>
    );
  }

  return (
    <button
      ref={buttonRef}
      id={id}
      type={type}
      hidden={hidden}
      autoFocus={autoFocus}
      tabIndex={tabIndex}
      className={classes}
      aria-label={label}
      title={titleText}
      aria-busy={busy || undefined}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-controls={controls}
      aria-haspopup={hasPopup}
      data-icon-button=""
      data-icon-size={size}
      data-icon-tone={tone}
      data-dialog-dismiss={dialogDismiss}
      disabled={disabled || busy}
      onClick={onClick}
      onMouseDown={onMouseDown}
    >
      {svg}
      {badge !== undefined && badge !== null && (
        <span className="icon-button-badge" aria-hidden="true">
          {badge}
        </span>
      )}
    </button>
  );
}

/** Primary or flow-starting button that keeps icon + visible text so calls to action stay obvious. */
export function ActionButton({
  icon,
  children,
  variant = "default",
  href,
  external,
  className,
  tooltip,
  title,
  onClick,
  ...props
}: Omit<ComponentProps<typeof Button>, "asChild"> & {
  icon: IconName;
  href?: string;
  external?: boolean;
  tooltip?: string;
}) {
  const classes = className ? `action-button ${className}` : "action-button";
  const resolvedTitle = tooltip ?? title;
  const content = (
    <>
      <Icon name={icon} size={16} />
      <span>{children}</span>
    </>
  );
  if (href) {
    const isExternal = external ?? /^https?:\/\//i.test(href);
    return (
      <Button variant={variant} className={classes} asChild>
        <a
          href={href}
          target={isExternal ? "_blank" : undefined}
          rel={isExternal ? "noopener noreferrer" : undefined}
          title={resolvedTitle}
          aria-label={props["aria-label"]}
          onClick={
            onClick as unknown as
              MouseEventHandler<HTMLAnchorElement> | undefined
          }
        >
          {content}
        </a>
      </Button>
    );
  }
  return (
    <Button
      variant={variant}
      className={classes}
      title={resolvedTitle}
      onClick={onClick}
      {...props}
    >
      {content}
    </Button>
  );
}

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

const iconDimensions: Record<IconButtonSize, string> = {
  row: "icon-button-row size-[1.875rem] rounded-md",
  card: "icon-button-card size-8 rounded-md",
  toolbar: "icon-button-toolbar size-9 rounded-lg",
};
const iconTones: Record<IconButtonTone, string> = {
  default:
    "border-[var(--field-border)] bg-[var(--surface)] text-[var(--ink)] enabled:hover:border-[var(--action)] enabled:hover:text-[var(--action)] aria-pressed:border-[var(--action)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)] aria-expanded:border-[var(--action)] aria-expanded:bg-[var(--accent-soft)] aria-expanded:text-[var(--accent)]",
  primary:
    "icon-button-primary border-[var(--action)] bg-[var(--action)] text-[var(--action-ink)] hover:border-[var(--action-hover)] hover:bg-[var(--action-hover)]",
  danger:
    "icon-button-danger border-[var(--danger)] bg-[var(--error-soft)] text-[var(--error)] hover:border-[var(--danger-hover)] hover:bg-[var(--danger)] hover:text-[var(--danger-ink)]",
  ghost:
    "icon-button-ghost border-transparent bg-transparent text-[var(--muted)] hover:bg-[var(--surface)] hover:border-[var(--field-border)] hover:text-[var(--ink)]",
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
    "icon-button relative inline-flex shrink-0 items-center justify-center border p-0 cursor-pointer no-underline focus-visible:outline-3 focus-visible:outline-[var(--focus)] focus-visible:outline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed aria-disabled:opacity-65",
    iconDimensions[size],
    iconTones[tone],
    className,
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
          <span
            className="absolute -top-1.5 -right-1.5 h-4.5 min-w-4.5 rounded-full bg-[var(--action)] px-1 text-center text-[length:var(--text-xs)] leading-4.5 font-bold text-[var(--action-ink)]"
            aria-hidden="true"
          >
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
        <span
          className="absolute -top-1.5 -right-1.5 h-4.5 min-w-4.5 rounded-full bg-[var(--action)] px-1 text-center text-[length:var(--text-xs)] leading-4.5 font-bold text-[var(--action-ink)]"
          aria-hidden="true"
        >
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
  const classes = ["action-button gap-2", className].filter(Boolean).join(" ");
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
      <Button variant={variant} size={props.size} className={classes} asChild>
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

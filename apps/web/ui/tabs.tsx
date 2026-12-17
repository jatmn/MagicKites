import * as TabsPrimitive from "@radix-ui/react-tabs";
import type { ComponentProps, KeyboardEvent } from "react";
import { cn } from "./cn.ts";

export interface TabItem<T extends string = string> {
  readonly id: T;
  readonly label: string;
}

export interface TabBarProps<T extends string = string> {
  tabs: readonly TabItem<T>[];
  activeTab: T;
  onSelectTab: (tab: T) => void;
  hrefFor: (tab: T) => string;
  idPrefix: string;
  ariaLabel: string;
  className?: string;
  tabClassName?: string;
  panelIdFor?: (tab: T) => string;
}

/** Accessible URL-hash-backed tab bar with roving tabIndex and arrow-key navigation. */
export function TabBar<T extends string>({
  tabs,
  activeTab,
  onSelectTab,
  hrefFor,
  idPrefix,
  ariaLabel,
  className = "ui-tabs",
  tabClassName = "ui-tab",
  panelIdFor,
}: TabBarProps<T>) {
  function onKeyDown(event: KeyboardEvent<HTMLAnchorElement>, index: number) {
    if (tabs.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft")
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextItem = tabs[nextIndex];
    if (!nextItem) return;
    const next = nextItem.id;
    onSelectTab(next);
    if (typeof document !== "undefined")
      document.getElementById(`${idPrefix}-tab-${next}`)?.focus();
  }

  return (
    <div
      className={cn(
        className,
        "mb-3 flex flex-wrap gap-1 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-1",
      )}
      role="tablist"
      aria-label={ariaLabel}
    >
      {tabs.map(({ id, label }, index) => {
        const selected = activeTab === id;
        return (
          <a
            key={id}
            id={`${idPrefix}-tab-${id}`}
            role="tab"
            className={cn(
              tabClassName,
              "inline-flex min-h-[2.15rem] items-center justify-center rounded-[var(--radius)] border border-transparent px-3 py-1 text-[length:var(--text-sm)] font-[620] whitespace-nowrap text-[var(--muted)] no-underline hover:text-[var(--ink)] aria-selected:border-[var(--accent-border)] aria-selected:bg-[var(--paper)] aria-selected:text-[var(--accent)]",
            )}
            href={hrefFor(id)}
            aria-selected={selected}
            aria-controls={
              panelIdFor ? panelIdFor(id) : `${idPrefix}-panel-${id}`
            }
            tabIndex={selected ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={(event) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                event.button !== 0
              )
                return;
              event.preventDefault();
              onSelectTab(id);
            }}
          >
            {label}
          </a>
        );
      })}
    </div>
  );
}

// Adapted from shadcn/ui tabs (MIT) for non-URL stateful tab panels.
// https://ui.shadcn.com/docs/components/radix/tabs
export function Tabs({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      className={cn("grid min-w-0 gap-[var(--space-3)]", className)}
      {...props}
    />
  );
}

export function TabsList({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      className={cn(
        "flex flex-wrap gap-[var(--space-1)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-[var(--space-1)]",
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        "inline-flex min-h-8.5 cursor-pointer items-center justify-center rounded-[var(--radius)] border border-transparent px-[var(--space-3)] py-[var(--space-1)] text-[length:var(--text-sm)] font-semibold whitespace-nowrap text-[var(--muted)] transition-colors hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] disabled:pointer-events-none disabled:opacity-50 data-[state=active]:border-[var(--accent-border)] data-[state=active]:bg-[var(--paper)] data-[state=active]:text-[var(--accent)]",
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn(
        "min-w-0 focus-visible:outline-2 focus-visible:outline-[var(--focus)]",
        className,
      )}
      {...props}
    />
  );
}
